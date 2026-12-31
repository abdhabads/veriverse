// Uploaded profile photos are stored on the user as image data. Sending that in
// every list made the feed about 1 MB, so API responses carry a short link to
// the photo instead (see the avatarUrl getter in models/User.ts).
import crypto from "crypto";
import sharp from "sharp";

const STORED_SIZE = 512;
const SERVED_SIZE = 256;
// A small file can still unpack into a huge picture.
const MAX_PIXELS = 50_000_000;
const FORMATS = new Set(["jpeg", "png", "webp", "gif"]);

export const isImageData = (value: string) => value.startsWith("data:");

const avatarPath = (userId: unknown) => `/api/avatars/${String(userId)}/`;

// Changes with the photo, so a new photo is never hidden by a saved old one.
export const avatarVersion = (stored: string) =>
  crypto.createHash("sha256").update(stored).digest("hex").slice(0, 16);

export function publicAvatarUrl(userId: unknown, stored?: string | null): string {
  if (!stored) return "";
  return isImageData(stored) ? `${avatarPath(userId)}${avatarVersion(stored)}` : stored;
}

// Clients send the whole profile back when they save, including this link. That
// means "keep my photo".
export const isOwnAvatarUrl = (userId: unknown, value: string) => value.startsWith(avatarPath(userId));

// Redrawing the photo also drops hidden details such as where it was taken.
async function redraw(dataUrl: string, size: number): Promise<Buffer | null> {
  const encoded = /^data:image\/[a-z0-9.+-]+;base64,([\s\S]+)$/i.exec(dataUrl)?.[1];
  if (!encoded) return null;
  try {
    const image = sharp(Buffer.from(encoded, "base64"), { limitInputPixels: MAX_PIXELS });
    const { format } = await image.metadata();
    if (!FORMATS.has(format ?? "")) return null;
    return await image.rotate().resize(size, size, { fit: "cover" }).webp({ quality: 82 }).toBuffer();
  } catch {
    return null;
  }
}

export const servedAvatar = (stored: string) => redraw(stored, SERVED_SIZE);

// Null when the upload is not a picture that can be read.
export async function avatarToStore(dataUrl: string): Promise<string | null> {
  const image = await redraw(dataUrl, STORED_SIZE);
  return image && `data:image/webp;base64,${image.toString("base64")}`;
}
