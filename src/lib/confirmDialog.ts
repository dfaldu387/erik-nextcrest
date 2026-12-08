import Swal from 'sweetalert2';

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);

export interface ConfirmOptions {
  title: string;
  // Each entry is one paragraph. Text is escaped, so file names and owner names are shown as typed.
  lines: string[];
  confirmText?: string;
  // Use for actions that delete or cannot be undone.
  danger?: boolean;
}

// Replaces window.confirm with a styled dialog. Resolves true only when the user confirms.
export async function confirmAction({ title, lines, confirmText = 'Confirm', danger = false }: ConfirmOptions): Promise<boolean> {
  const result = await Swal.fire({
    title: escapeHtml(title),
    html: lines.map((line) => `<p style="margin:0 0 8px;text-align:left">${escapeHtml(line)}</p>`).join(''),
    icon: danger ? 'warning' : 'question',
    showCancelButton: true,
    confirmButtonText: confirmText,
    cancelButtonText: 'Cancel',
    confirmButtonColor: danger ? '#dc2626' : '#7c3aed',
    reverseButtons: true,
    focusCancel: true,
  });
  return result.isConfirmed;
}
