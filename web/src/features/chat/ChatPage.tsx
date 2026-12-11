import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../../api/client.ts';
import { useAuthStore } from '../../stores/authStore.ts';
import { useChatStore } from '../../stores/chatStore.ts';
import ConversationPane from './ConversationPane.tsx';
import type { ChatDTO, WaAccountDTO, WaStatusDTO } from '@mb/shared';

function statusDot(status: WaAccountDTO['status']) {
  if (status === 'connected') return 'bg-green-500';
  if (status === 'qr_pending' || status === 'connecting') return 'bg-yellow-400';
  return 'bg-red-400';
}

/** One tab per linked WhatsApp number. */
function AccountTabs({ accounts, activeId, onSelect }: {
  accounts: WaAccountDTO[];
  activeId: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <nav className="flex shrink-0 gap-1 overflow-x-auto border-b border-gray-200 bg-white px-2 pt-1.5" role="tablist">
      {accounts.map((a) => {
        const active = a.accountId === activeId;
        return (
          <button
            key={a.accountId}
            role="tab"
            aria-selected={active}
            onClick={() => onSelect(a.accountId)}
            title={`${a.name}${a.phoneNumber ? ` · +${a.phoneNumber}` : ''} — ${a.status}`}
            className={`flex shrink-0 items-center gap-2 rounded-t-md border-b-2 px-3 py-2 text-sm ${
              active
                ? 'border-wa-teal bg-wa-panel font-medium text-gray-900'
                : 'border-transparent text-gray-600 hover:bg-gray-50'
            }`}
          >
            <span className={`inline-block h-2 w-2 rounded-full ${statusDot(a.status)}`} />
            <span>{a.name}</span>
            {a.phoneNumber && <span className="text-xs text-gray-400">+{a.phoneNumber}</span>}
            {a.unreadChats > 0 && (
              <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-wa-teal px-1.5 text-xs font-semibold text-white">
                {a.unreadChats}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}

/**
 * Shown instead of the chat window while the selected number isn't connected:
 * stored chats would be stale, so we don't show them until it reconnects.
 */
function NotConnectedPanel({ account }: { account: WaAccountDTO }) {
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const setWaStatus = useChatStore((s) => s.setWaStatus);
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { status } = account;
  const inProgress = status === 'connecting' || status === 'qr_pending';

  async function connect() {
    setBusy(true);
    setError(null);
    try {
      if (!inProgress) {
        setWaStatus(await api<WaStatusDTO>(`/api/wa/accounts/${account.accountId}/connect`, { method: 'POST' }));
      }
      navigate('/connect');
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  const label = `${account.name}${account.phoneNumber ? ` (+${account.phoneNumber})` : ''}`;

  return (
    <div className="chat-bg flex h-full items-center justify-center p-6">
      <div className="max-w-md rounded-lg bg-white px-8 py-7 text-center shadow-md">
        <div className="mb-3 flex justify-center">
          <span className={`inline-block h-3 w-3 rounded-full ${statusDot(status)}`} />
        </div>
        <h2 className="text-lg font-semibold text-gray-800">
          {status === 'connecting' ? `Reconnecting ${label}…` : `${label} is not connected`}
        </h2>
        <p className="mt-2 text-sm text-gray-500">
          {status === 'connecting'
            ? 'Chats will appear as soon as the connection is back.'
            : status === 'qr_pending'
              ? 'Waiting for the QR code to be scanned on the phone.'
              : 'New messages are not being received, so chats are hidden until this number is linked again.'}
        </p>
        {account.error && <p className="mt-3 text-sm text-red-600">{account.error}</p>}
        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
        {isAdmin ? (
          status !== 'connecting' && (
            <button
              disabled={busy}
              onClick={() => void connect()}
              className="mt-5 rounded bg-wa-teal px-5 py-2 text-sm font-medium text-white hover:bg-wa-teal-dark disabled:opacity-50"
            >
              {busy ? 'Starting…' : status === 'qr_pending' ? 'Show QR code' : 'Connect now'}
            </button>
          )
        ) : (
          status !== 'connecting' && (
            <p className="mt-5 text-sm font-medium text-gray-700">Ask an admin to reconnect this number.</p>
          )
        )}
      </div>
    </div>
  );
}

/** Full-area loader shown until the chat list is complete. */
function LoaderPanel({ title, detail, progress }: { title: string; detail?: string; progress?: number | null }) {
  return (
    <div className="chat-bg flex h-full items-center justify-center p-6">
      <div className="w-80 rounded-lg bg-white px-8 py-7 text-center shadow-md" role="status" aria-live="polite">
        <div className="mx-auto mb-4 h-9 w-9 animate-spin rounded-full border-4 border-gray-200 border-t-wa-teal" />
        <h2 className="text-base font-semibold text-gray-800">{title}</h2>
        {detail && <p className="mt-1.5 text-sm text-gray-500">{detail}</p>}
        {typeof progress === 'number' && (
          <div className="mt-4">
            <div className="h-1.5 overflow-hidden rounded-full bg-gray-200">
              <div className="h-full rounded-full bg-wa-teal transition-all" style={{ width: `${progress}%` }} />
            </div>
            <p className="mt-1 text-xs text-gray-500">{progress}%</p>
          </div>
        )}
      </div>
    </div>
  );
}

function timeLabel(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: '2-digit' });
}

function ChatListItem({ chat, active, onClick }: { chat: ChatDTO; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center gap-3 border-b border-gray-100 px-3 py-2.5 text-left hover:bg-gray-50 ${
        active ? 'bg-wa-panel' : 'bg-white'
      }`}
    >
      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gray-300 text-lg text-white">
        {chat.isGroup ? '👥' : chat.name.replace('+', '').charAt(0).toUpperCase()}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <span className="truncate text-[15px] font-medium text-gray-900">{chat.name}</span>
          <span className={`shrink-0 text-xs ${chat.unreadCount ? 'font-semibold text-wa-teal' : 'text-gray-400'}`}>
            {timeLabel(chat.lastMessageAt)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-sm text-gray-500">{chat.lastMessagePreview ?? ''}</span>
          {chat.unreadCount > 0 && (
            <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-wa-teal px-1.5 text-xs font-semibold text-white">
              {chat.unreadCount}
            </span>
          )}
        </div>
      </div>
    </button>
  );
}

export default function ChatPage() {
  const {
    accounts, accountsLoaded, activeAccountId, setActiveAccount, chats, chatsLoaded, chatsLoadingMore,
    activeChatId, openChat,
  } = useChatStore();
  const [search, setSearch] = useState('');
  const [params, setParams] = useSearchParams();

  // The selected number lives in the URL (?account=…) so each number can
  // also be kept open in its own browser tab.
  const requested = params.get('account');
  useEffect(() => {
    if (!accountsLoaded || accounts.length === 0) return;
    const valid = accounts.some((a) => a.accountId === requested);
    const id = valid ? requested! : (activeAccountId && accounts.some((a) => a.accountId === activeAccountId)
      ? activeAccountId
      : accounts[0]!.accountId);
    if (!valid) setParams({ account: id }, { replace: true });
    setActiveAccount(id);
  }, [accountsLoaded, accounts, requested, activeAccountId, setActiveAccount, setParams]);

  const selectAccount = (id: string) => {
    setSearch('');
    setParams({ account: id });
  };

  const activeAccount = accounts.find((a) => a.accountId === activeAccountId);
  const connected = activeAccount?.status === 'connected';
  const syncing = connected && !!activeAccount?.syncing;
  const ready = connected && !syncing;

  // Refresh the list quietly once a number is back online and its history is in
  const wasReady = useRef(ready);
  useEffect(() => {
    if (ready && !wasReady.current) void useChatStore.getState().loadChats().catch(() => {});
    wasReady.current = ready;
  }, [ready]);

  // Newly synced chats arrive via the 'chats:synced' socket event (see chatStore)
  const filtered = search
    ? chats.filter((c) => c.name.toLowerCase().includes(search.toLowerCase()))
    : chats;

  if (accountsLoaded && accounts.length === 0) {
    return (
      <div className="flex h-full items-center justify-center bg-wa-panel text-sm text-gray-500">
        No WhatsApp numbers yet — an admin can add one on the Connection tab.
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
    {accounts.length > 1 && (
      <AccountTabs accounts={accounts} activeId={activeAccountId} onSelect={selectAccount} />
    )}
    {!accountsLoaded || !activeAccount ? (
      <div className="min-h-0 flex-1">
        <LoaderPanel title="Loading chats…" />
      </div>
    ) : !connected ? (
      <div className="min-h-0 flex-1">
        <NotConnectedPanel account={activeAccount} />
      </div>
    ) : !chatsLoaded ? (
      <div className="min-h-0 flex-1">
        <LoaderPanel title="Loading chats…" />
      </div>
    ) : (
    <div className="flex min-h-0 flex-1">
      {/* Sidebar */}
      <aside className="flex w-[380px] shrink-0 flex-col border-r border-gray-200 bg-white">
        <div className="border-b border-gray-200 bg-wa-panel p-2.5">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search or start new chat"
            className="w-full rounded-lg bg-white px-3 py-1.5 text-sm outline-none"
          />
        </div>
        {syncing && (
          <div className="flex items-center gap-2 border-b border-gray-100 bg-yellow-50 px-3 py-1.5 text-xs text-gray-600" role="status">
            <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-gray-300 border-t-wa-teal" />
            Syncing chats from WhatsApp
            {typeof activeAccount.syncProgress === 'number' && ` · ${activeAccount.syncProgress}%`}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {chatsLoaded && filtered.length === 0 && (
            <p className="p-4 text-sm text-gray-400">
              {search
                ? 'No chats match your search.'
                : syncing
                  ? 'Your chats will appear here as they sync from WhatsApp.'
                  : 'No chats yet — they appear as messages arrive.'}
            </p>
          )}
          {filtered.map((c) => (
            <ChatListItem
              key={c.id}
              chat={c}
              active={c.id === activeChatId}
              onClick={() => void openChat(c.id)}
            />
          ))}
          {chatsLoadingMore && (
            <p className="flex items-center justify-center gap-2 p-3 text-xs text-gray-400">
              <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-gray-200 border-t-wa-teal" />
              Loading more chats…
            </p>
          )}
        </div>
      </aside>

      {/* Conversation */}
      <section className="min-w-0 flex-1">
        {activeChatId ? (
          <ConversationPane key={activeChatId} chatId={activeChatId} />
        ) : (
          <div className="chat-bg flex h-full items-center justify-center">
            <div className="rounded-lg bg-white/80 px-8 py-6 text-center shadow-sm">
              <h2 className="text-lg font-medium text-gray-700">MB Travels WhatsApp</h2>
              <p className="mt-1 text-sm text-gray-500">Select a chat to start messaging.</p>
            </div>
          </div>
        )}
      </section>
    </div>
    )}
    </div>
  );
}
