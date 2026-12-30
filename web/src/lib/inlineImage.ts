/**
 * 正文里插入的图片：存成 data: 地址，发送时服务端换成内嵌附件（cid:）。
 * 大图先缩到 1600px 宽、转成 JPEG，避免邮件太大；GIF 保留原图（可能是动图）。
 */
const MAX_WIDTH = 1600;
const KEEP_BYTES = 300 * 1024;
export const MAX_INLINE_BYTES = 8 * 1024 * 1024;

export const isImageFile = (f: Pick<File, 'type'>) => /^image\/(png|jpe?g|gif|webp)$/i.test(f.type);

/**
 * 剪贴板里的 HTML 有没有图片以外的内容。Excel、Word 复制时除了 HTML 还会放一张预览图，这时要粘贴 HTML；
 * 截图没有 HTML，浏览器「复制图片」的 HTML 里只有一个 <img>，这时要插入图片。
 */
export function hasPasteContent(html: string): boolean {
  const body = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(head|style|script|title|xml)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const text = body
    // 属性值里可能有 >（例如图片的 alt）
    .replace(/<(?:"[^"]*"|'[^']*'|[^'">])*>/g, '')
    .replace(/&(nbsp|#160|#xa0);/gi, ' ')
    .trim();
  // 选中的单元格可能都是空的，也按表格粘贴
  return text !== '' || (/<table\b/i.test(body) && !/<img\b/i.test(body));
}

/** 粘贴时要插进正文的图片；返回空表示交给编辑器按 HTML / 文字粘贴 */
export function pastedImages<F extends Pick<File, 'type'>>(files: F[], html: string): F[] {
  const images = files.filter(isImageFile);
  return images.length && hasPasteContent(html) ? [] : images;
}

const readAsDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(blob);
  });

export async function imageToDataUrl(file: File): Promise<string> {
  if (file.size > MAX_INLINE_BYTES && file.type === 'image/gif') throw new Error('too large');
  if (file.type === 'image/gif') return readAsDataUrl(file);
  const bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width <= MAX_WIDTH && file.size <= KEEP_BYTES) return readAsDataUrl(file);
    const scale = Math.min(1, MAX_WIDTH / bitmap.width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d')!;
    // PNG 转 JPEG 时透明部分填白，避免变黑
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    if (!blob) return readAsDataUrl(file);
    if (blob.size > MAX_INLINE_BYTES) throw new Error('too large');
    return readAsDataUrl(blob);
  } finally {
    bitmap.close();
  }
}
