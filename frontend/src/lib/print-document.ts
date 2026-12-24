/**
 * Show a document the server rendered in its own window and open the print dialog.
 *
 * The window is opened before the request, while the click is still the reason
 * for it: a browser blocks one opened after an `await`. It must not be opened
 * with `noopener` either, because window.open() then returns null and there is
 * nothing to write the document into. The lab report button did both, so it
 * never showed anything and never said why.
 */
export class PrintWindowBlocked extends Error {}

export async function printDocument(load: () => Promise<string>): Promise<void> {
  const target = window.open("", "_blank");
  if (!target) throw new PrintWindowBlocked();
  try {
    const html = await load();
    target.document.open();
    target.document.write(html);
    target.document.close();
    target.focus();
    target.print();
  } catch (error) {
    target.close();
    throw error;
  }
}
