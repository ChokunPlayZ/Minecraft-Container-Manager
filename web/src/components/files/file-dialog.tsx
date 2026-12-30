import type { ReactNode } from 'react';
import { DialogBackdrop } from '../ui/dialog-backdrop';

/** The frame shared by the file workspace's dialogs. */
export function FileDialog({ title, description, busy = false, wide = false, onClose, footer, children }: {
  title: string;
  description?: ReactNode;
  busy?: boolean;
  wide?: boolean;
  onClose: () => void;
  footer: ReactNode;
  children: ReactNode;
}) {
  return (
    <DialogBackdrop onDismiss={() => { if (!busy) onClose(); }} className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div aria-busy={busy} className={`flex max-h-full w-full flex-col overflow-hidden rounded-xl border bg-card text-card-foreground ${wide ? 'max-w-4xl' : 'max-w-xl'}`}>
        <div className="shrink-0 border-b p-4 sm:px-6">
          <h2 className="text-lg font-semibold">{title}</h2>
          {description && <div className="mt-1 break-words text-sm text-muted-foreground">{description}</div>}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        <div className="flex shrink-0 flex-col gap-2 border-t p-4 sm:flex-row sm:flex-wrap sm:justify-end sm:px-6">{footer}</div>
      </div>
    </DialogBackdrop>
  );
}
