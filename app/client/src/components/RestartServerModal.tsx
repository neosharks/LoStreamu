import { toast } from 'sonner';
import { ConfirmModal } from './ConfirmModal';
import { settingsApi } from '@/api/settings';

interface RestartServerModalProps {
  open: boolean;
  onClose: () => void;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// The server exits a second after answering, so the first poll waits long enough
// to only ever reach the restarted process.
async function waitForServer(): Promise<boolean> {
  const deadline = Date.now() + 3 * 60 * 1000;
  await sleep(3000);
  while (Date.now() < deadline) {
    try {
      const res = await fetch('/api/ytdlp/version', { credentials: 'include' });
      if (res.ok) return true;
    } catch {}
    await sleep(2000);
  }
  return false;
}

export function RestartServerModal({ open, onClose }: RestartServerModalProps) {
  const restart = async () => {
    try {
      await settingsApi.restartServer();
    } catch (err: any) {
      // The server restarts even when its reset failed — say so, then reconnect.
      toast.error(err.response?.data?.error || 'Reset failed — restarting anyway');
    }
    if (await waitForServer()) window.location.reload();
    else toast.error('Server did not come back within 3 minutes.');
  };

  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      title="Restart server?"
      description="Starts the server fresh: unfinished downloads restart from the beginning, and thumbnails, caches, saved site cookies and partial files are cleared. Your videos, users, settings and favorites are kept. The page reloads when the server is back."
      confirmLabel="Restart server"
      danger
      onConfirm={restart}
    />
  );
}
