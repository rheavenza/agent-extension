/**
 * The text of a PDF, page by page. pdf.js is large, so it is loaded only when a PDF turns up. The
 * legacy build is used because the modern one needs a newer browser than many companies run.
 */
export async function pdfToText(bytes: Uint8Array, name: string, maxChars: number): Promise<{ text: string; pages: number }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc ||= (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
  // pdf.js takes over the buffer it is given, so it gets a copy.
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  try {
    const doc = await task.promise.catch((e: Error) => {
      throw new Error(
        e.name === 'PasswordException'
          ? `${name} is password-protected. Ask the user for a copy without a password.`
          : `${name} couldn't be read as a PDF (${e.message}).`,
      );
    });
    let text = '';
    let found = false;
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const { items } = await page.getTextContent();
      const body = items.map((i) => ('str' in i ? i.str + (i.hasEOL ? '\n' : '') : '')).join('').trim();
      page.cleanup();
      if (body) found = true;
      text += `${n > 1 ? '\n\n' : ''}--- Page ${n} of ${doc.numPages} ---\n${body || '(no text on this page)'}`;
      if (text.length > maxChars) throw new Error(`${name} has more text than one workspace file can hold.`);
    }
    if (!found) {
      throw new Error(`${name} has no text in it: its pages are probably scans. Ask the user for screenshots of the pages that matter, which can be opened as images.`);
    }
    return { text, pages: doc.numPages };
  } finally {
    await task.destroy();
  }
}
