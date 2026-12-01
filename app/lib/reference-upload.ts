// Leave room below common proxy limits for the JSON forwarded to the provider.
const MAX_REQUEST_BYTES = 3_900_000;
const MAX_CANVAS_EDGE = 4096;
const INLINE_IMAGE = /^data:image\//i;
const RESIZABLE_IMAGE = /^data:image\/(?:png|jpeg|webp);base64,/i;

export const OVERSIZE_REQUEST_MESSAGE =
  "The image request is too large. Try a smaller reference or attach fewer images.";

function openImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Could not read the reference image."));
    image.src = url;
  });
}

function readDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function shrinkImage(url: string, byteBudget: number): Promise<string> {
  if (!RESIZABLE_IMAGE.test(url)) throw new Error(OVERSIZE_REQUEST_MESSAGE);

  const image = await openImage(url);
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error(OVERSIZE_REQUEST_MESSAGE);

  let scale = Math.min(1, MAX_CANVAS_EDGE / Math.max(image.naturalWidth, image.naturalHeight));

  const draw = () => {
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
  };

  draw();
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  let hasTransparency = false;
  for (let index = 3; index < pixels.length; index += 4) {
    if (pixels[index] < 255) {
      hasTransparency = true;
      break;
    }
  }

  const mimeType = hasTransparency ? "image/png" : "image/jpeg";
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const quality = attempt === 0 ? 0.94 : 0.86;
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mimeType, quality));
    if (blob && Math.ceil(blob.size / 3) * 4 + 32 <= byteBudget) {
      return readDataUrl(blob);
    }
    // Give opaque images another try at the same dimensions before resizing.
    if (attempt === 0 && !hasTransparency) continue;
    scale *= 0.7;
    draw();
  }

  throw new Error(OVERSIZE_REQUEST_MESSAGE);
}

/** Re-encode oversized inline references only for transport. */
export async function fitImageRequest<T extends { inputImages: { url: string }[] }>(
  payload: T,
): Promise<T> {
  const originalSize = new Blob([JSON.stringify(payload)]).size;
  if (originalSize <= MAX_REQUEST_BYTES) return payload;

  const inlineImages = payload.inputImages.filter(({ url }) => INLINE_IMAGE.test(url));
  const inlineBytes = inlineImages.reduce((total, { url }) => total + url.length, 0);
  const availableBytes = MAX_REQUEST_BYTES - (originalSize - inlineBytes);
  if (inlineImages.length === 0 || availableBytes <= 0) throw new Error(OVERSIZE_REQUEST_MESSAGE);

  // Keep smaller images as-is and share the remaining space among the larger ones.
  let budget = availableBytes;
  let remaining = inlineImages.length;
  for (const { url } of [...inlineImages].sort((a, b) => a.url.length - b.url.length)) {
    if (url.length > budget / remaining) break;
    budget -= url.length;
    remaining -= 1;
  }
  const perImageBudget = Math.floor(budget / remaining);
  const inputImages = [];
  for (const image of payload.inputImages) {
    const url = INLINE_IMAGE.test(image.url) && image.url.length > perImageBudget
      ? await shrinkImage(image.url, perImageBudget)
      : image.url;
    inputImages.push({ ...image, url });
  }

  const fitted = { ...payload, inputImages };
  if (new Blob([JSON.stringify(fitted)]).size > MAX_REQUEST_BYTES) {
    throw new Error(OVERSIZE_REQUEST_MESSAGE);
  }
  return fitted;
}
