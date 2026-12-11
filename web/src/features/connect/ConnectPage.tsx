import { useState } from 'react';
import { api } from '../../api/client.ts';
import { useAuthStore } from '../../stores/authStore.ts';
import { useChatStore } from '../../stores/chatStore.ts';
import type { WaAccountDTO, WaStatusDTO } from '@mb/shared';

const STATUS_LABEL: Record<WaAccountDTO['status'], string> = {
  connected: 'Connected',
  connecting: 'Connecting…',
  qr_pending: 'Waiting for QR scan',
  disconnected: 'Not connected',
  logged_out: 'Logged out',
};

function AccountCard({ account, isAdmin }: { account: WaAccountDTO; isAdmin: boolean }) {
  const setWaStatus = useChatStore((s) => s.setWaStatus);
  const setAccounts = useChatStore((s) => s.setAccounts);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(account.name);
  const { status } = account;
  const base = `/api/wa/accounts/${account.accountId}`;

  async function call(action: 'connect' | 'logout') {
    setBusy(true);
    setError(null);
    try {
      setWaStatus(await api<WaStatusDTO>(`${base}/${action}`, { method: 'POST' }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function rename() {
    if (!name.trim() || name.trim() === account.name) {
      setRenaming(false);
      return;
    }
    try {
      const data = await api<{ accounts: WaAccountDTO[] }>(base, {
        method: 'PATCH',
        body: JSON.stringify({ name: name.trim() }),
      });
      setAccounts(data.accounts);
      setRenaming(false);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="flex w-80 flex-col rounded-lg bg-white p-6 text-center shadow-md">
      {renaming ? (
        <form
          className="mb-2 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void rename();
          }}
        >
          <input
            autoFocus
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
            className="min-w-0 flex-1 rounded border border-gray-300 px-2 py-1 text-sm"
          />
          <button className="rounded bg-wa-teal px-3 py-1 text-sm text-white">Save</button>
        </form>
      ) : (
        <h2 className="mb-1 flex items-center justify-center gap-2 text-base font-semibold text-gray-800">
          {account.name}
          {isAdmin && (
            <button
              onClick={() => {
                setName(account.name);
                setRenaming(true);
              }}
              className="text-xs font-normal text-gray-400 hover:text-gray-600"
            >
              Rename
            </button>
          )}
        </h2>
      )}
      <p className="mb-4 text-sm text-gray-500">
        {STATUS_LABEL[status]}
        {account.phoneNumber && <> · +{account.phoneNumber}</>}
      </p>

      {status === 'qr_pending' && account.qrDataUrl && (
        <div className="mb-4">
          <img src={account.qrDataUrl} alt={`QR code for ${account.name}`} className="mx-auto h-56 w-56" />
          <p className="mt-2 text-xs text-gray-600">
            On the phone for this number: WhatsApp → <b>Linked devices</b> → <b>Link a device</b>, then scan.
          </p>
        </div>
      )}

      {status === 'connected' && (
        <p className="mb-4 text-sm text-green-700">Messages on this number are being recorded.</p>
      )}

      {(account.error || error) && <p className="mb-4 text-sm text-red-600">{account.error ?? error}</p>}

      {isAdmin && (
        <div className="mt-auto flex justify-center gap-3">
          {(status === 'disconnected' || status === 'logged_out') && (
            <button
              disabled={busy}
              onClick={() => void call('connect')}
              className="rounded bg-wa-teal px-4 py-2 text-sm font-medium text-white hover:bg-wa-teal-dark disabled:opacity-50"
            >
              {busy ? 'Starting…' : 'Connect / Show QR'}
            </button>
          )}
          {(status === 'connected' || status === 'qr_pending' || status === 'connecting') && (
            <button
              disabled={busy}
              onClick={() => {
                if (confirm(`Unlink ${account.name}? You will need to scan its QR again.`)) {
                  void call('logout');
                }
              }}
              className="rounded border border-red-300 px-4 py-2 text-sm font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
            >
              Unlink device
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function AddNumber() {
  const setAccounts = useChatStore((s) => s.setAccounts);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add() {
    setBusy(true);
    setError(null);
    try {
      const data = await api<{ accounts: WaAccountDTO[] }>('/api/wa/accounts', {
        method: 'POST',
        body: JSON.stringify({ name: name.trim() }),
      });
      setAccounts(data.accounts);
      // Go straight to the QR for the new number
      const added = data.accounts[data.accounts.length - 1];
      if (added) {
        const status = await api<WaStatusDTO>(`/api/wa/accounts/${added.accountId}/connect`, { method: 'POST' });
        useChatStore.getState().setWaStatus(status);
      }
      setName('');
      setOpen(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        className="flex w-80 items-center justify-center rounded-lg border-2 border-dashed border-gray-300 p-6 text-sm font-medium text-gray-500 hover:border-wa-teal hover:text-wa-teal"
      >
        + Add another number
      </button>
    );
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) void add();
      }}
      className="flex w-80 flex-col gap-3 rounded-lg bg-white p-6 shadow-md"
    >
      <h2 className="text-base font-semibold text-gray-800">Add a WhatsApp number</h2>
      <label className="text-left text-sm text-gray-600">
        Name shown on its tab
        <input
          autoFocus
          value={name}
          maxLength={60}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Sales line"
          className="mt-1 w-full rounded border border-gray-300 px-3 py-1.5 text-sm"
        />
      </label>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={() => setOpen(false)} className="rounded px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-100">
          Cancel
        </button>
        <button
          disabled={busy || !name.trim()}
          className="rounded bg-wa-teal px-4 py-1.5 text-sm font-medium text-white hover:bg-wa-teal-dark disabled:opacity-50"
        >
          {busy ? 'Adding…' : 'Add and show QR'}
        </button>
      </div>
    </form>
  );
}

export default function ConnectPage() {
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const accounts = useChatStore((s) => s.accounts);

  return (
    <div className="h-full overflow-y-auto bg-wa-panel p-8">
      <h1 className="mb-1 text-center text-lg font-semibold text-gray-800">WhatsApp Numbers</h1>
      <p className="mb-6 text-center text-sm text-gray-500">
        Each linked number gets its own tab on the Chats page.
      </p>
      <div className="flex flex-wrap items-stretch justify-center gap-6">
        {accounts.map((a) => (
          <AccountCard key={a.accountId} account={a} isAdmin={isAdmin} />
        ))}
        {isAdmin && <AddNumber />}
      </div>
      {!isAdmin && <p className="mt-6 text-center text-sm text-gray-500">Only an admin can manage connections.</p>}
    </div>
  );
}
