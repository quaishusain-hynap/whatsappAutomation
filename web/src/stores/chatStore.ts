import { create } from 'zustand';
import type { ChatDTO, MessageDTO, MessageStatus, WaAccountDTO, WaStatusDTO } from '@mb/shared';
import { api, ApiError } from '../api/client.ts';

/** Where a message's not-yet-stored media file stands. */
export type MediaFetchState = 'loading' | 'unavailable' | 'offline' | 'error';

function sortChats(chats: ChatDTO[]): ChatDTO[] {
  return [...chats].sort((a, b) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? ''));
}

/** Chats shown before the list appears; the rest load in the background. */
const FIRST_CHAT_PAGE = 30;
const CHAT_PAGE = 200;
/** Bumped by every list load, so an older background load stops. */
let chatsLoadGen = 0;

/** Union by id, keeping whichever copy has the newer last message. */
function mergeChats(a: ChatDTO[], b: ChatDTO[]): ChatDTO[] {
  const byId = new Map(a.map((c) => [c.id, c]));
  for (const c of b) {
    const prev = byId.get(c.id);
    if (!prev || (c.lastMessageAt ?? '') >= (prev.lastMessageAt ?? '')) byId.set(c.id, c);
  }
  return sortChats([...byId.values()]);
}

/** Sync refreshes of the chat list run at most this often. */
const SYNC_REFRESH_MS = 2_000;
let syncRefresh: ReturnType<typeof setTimeout> | null = null;

/** Messages fetched when a chat opens, and per "load previous" click. */
const PAGE_SIZE = 20;

// Unread counts on the number tabs: refresh at most once a second
let accountsRefresh: ReturnType<typeof setTimeout> | null = null;
function refreshAccountsSoon() {
  if (accountsRefresh) return;
  accountsRefresh = setTimeout(() => {
    accountsRefresh = null;
    void useChatStore.getState().loadAccounts();
  }, 1000);
}

interface ChatState {
  /** Linked WhatsApp numbers, each shown as a tab. */
  accounts: WaAccountDTO[];
  accountsLoaded: boolean;
  /** The number whose chats are listed. */
  activeAccountId: string | null;
  chats: ChatDTO[];
  chatsLoaded: boolean;
  /** Older chats are still being fetched in the background. */
  chatsLoadingMore: boolean;
  activeChatId: string | null;
  messages: Record<string, MessageDTO[]>;
  hasMore: Record<string, boolean>;
  replyTo: MessageDTO | null;
  /** Media downloads from WhatsApp, by message id (absent = not tried yet). */
  mediaState: Record<string, MediaFetchState>;

  loadAccounts: () => Promise<void>;
  setAccounts: (accounts: WaAccountDTO[]) => void;
  setActiveAccount: (accountId: string) => void;
  /**
   * Fetch the chat list. With nothing on screen yet, the first page shows at
   * once and the rest is appended as it arrives; otherwise the list is
   * refreshed in place once complete, so it never shrinks or flickers.
   */
  loadChats: () => Promise<void>;
  openChat: (chatId: string) => Promise<void>;
  loadOlder: (chatId: string) => Promise<void>;
  sendMessage: (input: { text?: string; mediaId?: string }) => Promise<void>;
  retryMessage: (chatId: string, messageId: string) => Promise<void>;
  setReplyTo: (m: MessageDTO | null) => void;
  fetchMedia: (chatId: string, messageId: string) => Promise<void>;

  // socket handlers
  onNewMessage: (m: MessageDTO) => void;
  onMessageUpdated: (m: MessageDTO) => void;
  onMessageStatus: (p: { chatId: string; messageId: string; status: MessageStatus }) => void;
  onChatUpdated: (c: ChatDTO) => void;
  onChatMerged: (p: { fromChatId: string; intoChatId: string }) => void;
  setWaStatus: (s: WaStatusDTO) => void;
  /** Background history sync stored more chats: refresh the list quietly. */
  onChatsSynced: (accountId: string) => void;
}

export const useChatStore = create<ChatState>((set, get) => ({
  accounts: [],
  accountsLoaded: false,
  activeAccountId: null,
  chats: [],
  chatsLoaded: false,
  chatsLoadingMore: false,
  activeChatId: null,
  messages: {},
  hasMore: {},
  replyTo: null,
  mediaState: {},

  async loadAccounts() {
    const data = await api<{ accounts: WaAccountDTO[] }>('/api/wa/accounts');
    get().setAccounts(data.accounts);
  },

  setAccounts(accounts) {
    set((s) => ({
      // Keep a QR we already have: the list endpoint and the admin socket race
      accounts: accounts.map((a) => {
        const prev = s.accounts.find((p) => p.accountId === a.accountId);
        return a.qrDataUrl == null && a.status === 'qr_pending' && prev?.qrDataUrl
          ? { ...a, qrDataUrl: prev.qrDataUrl }
          : a;
      }),
      accountsLoaded: true,
    }));
  },

  setActiveAccount(accountId) {
    if (get().activeAccountId === accountId) return;
    // Clear the list so the previous number's chats never flash under this tab
    set({
      activeAccountId: accountId, chats: [], chatsLoaded: false, chatsLoadingMore: false, activeChatId: null, replyTo: null,
    });
    void get().loadChats();
  },

  async loadChats() {
    const accountId = get().activeAccountId;
    if (!accountId) return;
    const gen = ++chatsLoadGen;
    // Ignore responses for a tab the user already left, or a superseded load
    const stale = () => gen !== chatsLoadGen || get().activeAccountId !== accountId;
    const page = (offset: number, limit: number) =>
      api<{ chats: ChatDTO[]; hasMore: boolean }>(
        `/api/chats?${new URLSearchParams({ accountId, offset: String(offset), limit: String(limit) })}`,
      );

    const progressive = !get().chatsLoaded || get().chats.length === 0;
    let fetched: ChatDTO[] = [];
    let offset = 0;
    let hasMore = true;
    try {
      while (hasMore) {
        const data = await page(offset, offset === 0 ? FIRST_CHAT_PAGE : CHAT_PAGE);
        if (stale()) return;
        fetched = fetched.concat(data.chats);
        offset += data.chats.length;
        hasMore = data.hasMore && data.chats.length > 0;
        if (progressive) {
          // Chats that arrived over the socket meanwhile are kept
          set((s) => ({
            chats: mergeChats(s.chatsLoaded ? s.chats : [], fetched),
            chatsLoaded: true,
            chatsLoadingMore: hasMore,
          }));
        } else {
          set({ chatsLoadingMore: hasMore });
        }
      }
      if (!progressive) {
        // Fresh copies win ties; chats merged away are dropped by their socket event
        set((s) => ({ chats: mergeChats(s.chats, fetched) }));
      }
    } catch (err) {
      if (stale()) return;
      set({ chatsLoaded: true, chatsLoadingMore: false });
      if (offset === 0) throw err;
    }
  },

  async openChat(chatId) {
    set({ activeChatId: chatId, replyTo: null });
    refreshAccountsSoon();
    // clear unread badge locally + server-side
    set((s) => ({
      chats: s.chats.map((c) => (c.id === chatId ? { ...c, unreadCount: 0 } : c)),
    }));
    void api(`/api/chats/${chatId}/read`, { method: 'POST' }).catch(() => {});
    if (!get().messages[chatId]) {
      const data = await api<{ messages: MessageDTO[]; hasMore: boolean }>(
        `/api/chats/${chatId}/messages?limit=${PAGE_SIZE}`,
      );
      set((s) => ({
        messages: { ...s.messages, [chatId]: data.messages },
        hasMore: { ...s.hasMore, [chatId]: data.hasMore },
      }));
    }
  },

  async loadOlder(chatId) {
    const existing = get().messages[chatId] ?? [];
    const oldest = existing[0];
    if (!oldest) return;
    const data = await api<{ messages: MessageDTO[]; hasMore: boolean }>(
      `/api/chats/${chatId}/messages?${new URLSearchParams({
        limit: String(PAGE_SIZE),
        before: oldest.timestamp,
        beforeId: oldest.id,
      })}`,
    );
    set((s) => ({
      messages: { ...s.messages, [chatId]: [...data.messages, ...(s.messages[chatId] ?? [])] },
      hasMore: { ...s.hasMore, [chatId]: data.hasMore },
    }));
  },

  async sendMessage(input) {
    const chatId = get().activeChatId;
    if (!chatId) return;
    const replyTo = get().replyTo;
    set({ replyTo: null });
    // The server emits message:new over the socket; onNewMessage dedupes,
    // so we don't insert the response here to avoid double-adding.
    await api(`/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ ...input, quotedMessageId: replyTo?.id }),
    });
  },

  async retryMessage(chatId, messageId) {
    await api(`/api/chats/${chatId}/messages/${messageId}/retry`, { method: 'POST' });
  },

  onChatsSynced(accountId) {
    if (accountId !== get().activeAccountId || syncRefresh) return;
    syncRefresh = setTimeout(() => {
      syncRefresh = null;
      if (get().activeAccountId === accountId) void get().loadChats().catch(() => {});
    }, SYNC_REFRESH_MS);
  },

  setReplyTo(m) {
    set({ replyTo: m });
  },

  async fetchMedia(chatId, messageId) {
    if (get().mediaState[messageId] === 'loading') return;
    const mark = (state: MediaFetchState | null) =>
      set((s) => {
        const next = { ...s.mediaState };
        if (state) next[messageId] = state;
        else delete next[messageId];
        return { mediaState: next };
      });
    mark('loading');
    try {
      const data = await api<{ message: MessageDTO | null }>(
        `/api/chats/${chatId}/messages/${messageId}/media`,
        { method: 'POST' },
      );
      if (data.message) get().onMessageUpdated(data.message);
      mark(null);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      mark(status === 410 ? 'unavailable' : status === 409 ? 'offline' : 'error');
    }
  },

  onNewMessage(m) {
    set((s) => {
      const list = s.messages[m.chatId];
      if (!list) return {}; // chat not loaded yet — chat:updated will refresh the sidebar
      if (list.some((x) => x.id === m.id)) return {};
      return { messages: { ...s.messages, [m.chatId]: [...list, m] } };
    });
  },

  onMessageUpdated(m) {
    set((s) => {
      const list = s.messages[m.chatId];
      if (!list) return {};
      return {
        messages: {
          ...s.messages,
          // Updates don't resolve group sender names — keep the one we have
          [m.chatId]: list.map((x) => (x.id === m.id ? { ...m, senderName: m.senderName ?? x.senderName } : x)),
        },
      };
    });
  },

  onMessageStatus({ chatId, messageId, status }) {
    set((s) => {
      const list = s.messages[chatId];
      if (!list) return {};
      return {
        messages: {
          ...s.messages,
          [chatId]: list.map((x) => (x.id === messageId ? { ...x, status } : x)),
        },
      };
    });
  },

  onChatUpdated(c) {
    refreshAccountsSoon();
    set((s) => {
      // Other numbers' chats only move their tab's unread badge
      if (c.accountId !== s.activeAccountId) return {};
      const others = s.chats.filter((x) => x.id !== c.id);
      // keep local unread at 0 for the chat the user is looking at
      const unread = s.activeChatId === c.id ? 0 : c.unreadCount;
      return { chats: sortChats([...others, { ...c, unreadCount: unread }]) };
    });
  },

  onChatMerged({ fromChatId, intoChatId }) {
    const wasActive = get().activeChatId === fromChatId || get().activeChatId === intoChatId;
    set((s) => {
      // Drop the duplicate, and the merged chat's cached messages so they reload in full
      const { [fromChatId]: _from, [intoChatId]: _into, ...messages } = s.messages;
      return {
        chats: s.chats.filter((c) => c.id !== fromChatId),
        messages,
        activeChatId: wasActive ? null : s.activeChatId,
      };
    });
    if (wasActive) void get().openChat(intoChatId);
  },

  setWaStatus(status) {
    set((s) => {
      if (!s.accounts.some((a) => a.accountId === status.accountId)) {
        refreshAccountsSoon(); // a number we don't know yet (added elsewhere)
        return {};
      }
      return {
        accounts: s.accounts.map((a) =>
          a.accountId === status.accountId
            ? {
                ...a,
                ...status,
                // Staff broadcasts carry no QR — don't wipe the admin copy
                qrDataUrl: status.status === 'qr_pending' ? (status.qrDataUrl ?? a.qrDataUrl) : null,
                phoneNumber: status.phoneNumber ?? a.phoneNumber,
              }
            : a,
        ),
      };
    });
  },
}));
