// Real local test MongoDB, same pattern as trendingClaimsIntegration.test.ts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import sharp from "sharp";
import Comment from "@/models/Comment";
import Conversation from "@/models/Conversation";
import Follow from "@/models/Follow";
import Post from "@/models/Post";
import SavedPost from "@/models/SavedPost";
import User from "@/models/User";
import { GET as access } from "@/app/api/access/route";
import { GET as avatar } from "@/app/api/avatars/[id]/[version]/route";
import { GET as followers } from "@/app/api/followers/[id]/route";
import { GET as me } from "@/app/api/me/route";
import { GET as chats } from "@/app/api/messages/conversations/route";
import { GET as comments } from "@/app/api/posts/[id]/comments/route";
import { GET as feed } from "@/app/api/posts/route";
import { GET as profile, PATCH as saveProfile } from "@/app/api/profile/route";
import { GET as saved } from "@/app/api/saved/route";
import { GET as search } from "@/app/api/search/route";
import { GET as user } from "@/app/api/users/[username]/route";
import { avatarToStore } from "@/lib/avatar";

const uri = process.env.MONGO_URI;
process.env.JWT_SECRET ||= "test-only-secret";
const id = new mongoose.Types.ObjectId();
const friendId = new mongoose.Types.ObjectId();
const name = `avatar_${id}`;
let photo = "";
let postId: mongoose.Types.ObjectId;

const picture = async (color: string) =>
  `data:image/jpeg;base64,${(
    await sharp({ create: { width: 900, height: 1200, channels: 3, background: color } })
      .withExif({ IFD0: { Make: "SecretCamera" } })
      .jpeg()
      .toBuffer()
  ).toString("base64")}`;

const request = (path = "/", body?: unknown) =>
  new Request(`http://localhost${path}`, {
    method: body ? "PATCH" : "GET",
    headers: { authorization: `Bearer ${jwt.sign({ id }, process.env.JWT_SECRET!)}` },
    body: body ? JSON.stringify(body) : undefined,
  });
const params = <T>(value: T) => ({ params: Promise.resolve(value) });
const open = (link: string) => {
  const [owner, version] = link.split("/").slice(-2);
  return avatar(request(link), params({ id: owner, version }));
};
const save = async (avatarUrl: string) => {
  const res = await saveProfile(request("/", { username: name, bio: "Hello", avatarUrl }));
  return { status: res.status, body: await res.json() };
};
const stored = async (): Promise<string> => (await User.collection.findOne({ _id: id }))!.avatarUrl;

beforeAll(async () => {
  if (!uri) throw new Error("MONGO_URI is not set");
  await mongoose.connect(uri);
  photo = await picture("#e8623f");
  const base = { password: "hashed_password_not_real", avatarUrl: photo };
  await User.create([
    { ...base, _id: id, username: name, email: `${id}@test.com` },
    { ...base, _id: friendId, username: `friend_${id}`, email: `${friendId}@test.com` },
  ]);
  postId = (await Post.create({ author: id, content: `Avatar test ${id}` }))._id;
  await Comment.create({ post: postId, author: friendId, content: "Hi" });
  await SavedPost.create({ post: postId, user: id });
  await Follow.create({ follower: friendId, following: id });
  await Conversation.create({
    participants: [id, friendId], participantKey: `${id}_${friendId}`,
    participantState: [{ user: id }, { user: friendId }], lastMessageAt: new Date(),
  });
});
afterAll(async () => {
  await Promise.all([
    User.deleteMany({ _id: { $in: [id, friendId] } }),
    Post.deleteMany({ _id: postId }),
    Comment.deleteMany({ post: postId }),
    SavedPost.deleteMany({ post: postId }),
    Follow.deleteMany({ following: id }),
    Conversation.deleteMany({ participants: id }),
  ]);
  await mongoose.disconnect();
});

it("never puts image data in a response, and gives a link instead", async () => {
  const responses: Record<string, Response> = {
    feed: await feed(request("/api/posts")),
    comments: await comments(request(), params({ id: String(postId) })),
    search: await search(request(`/api/search?q=${id}`)),
    user: await user(request(), params({ username: name })),
    profile: await profile(request()),
    access: await access(request()),
    me: await me(request()),
    chats: await chats(request()),
    saved: await saved(request()),
    followers: await followers(request(`/api/followers/${id}?mode=followers`), params({ id: String(id) })),
  };
  for (const [route, res] of Object.entries(responses)) {
    const text = await res.text();
    expect(res.status, route).toBe(200);
    expect(text, route).not.toContain("data:image");
    if (route !== "saved") expect(text, route).toContain("/api/avatars/");
  }
});

describe("the photo link", () => {
  it("serves a small picture that phones can keep, without hidden details", async () => {
    const res = await open((await (await access(request())).json()).user.avatarUrl);
    const body = Buffer.from(await res.arrayBuffer());
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("cache-control")).toContain("max-age=2592000");
    const { width, height, exif } = await sharp(body).metadata();
    expect([width, height, exif]).toEqual([256, 256, undefined]);
    expect(body.length).toBeLessThan(photo.length);
  });

  it("does not serve unknown people, old links or files that are not photos", async () => {
    expect((await open(`/api/avatars/${id}/0000`)).status).toBe(404);
    expect((await open(`/api/avatars/${new mongoose.Types.ObjectId()}/0000`)).status).toBe(404);
    expect((await open("/api/avatars/nonsense/0000")).status).toBe(404);
    const svg = `data:image/svg+xml;base64,${Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' width='9' height='9'/>").toString("base64")}`;
    expect(await avatarToStore(svg)).toBeNull();
  });
});

describe("saving a profile", () => {
  it("keeps the photo when the link is sent back unchanged", async () => {
    const link = (await (await profile(request())).json()).user.avatarUrl;
    const { status, body } = await save(link);
    expect(status).toBe(200);
    expect(body.user.avatarUrl).toBe(link);
    expect(await stored()).toBe(photo);
  });

  it("does not accept someone else's photo link", async () => {
    expect((await save(`/api/avatars/${friendId}/0000`)).status).toBe(400);
  });

  it("shrinks a new photo, gives it a new link and retires the old one", async () => {
    const before = (await (await profile(request())).json()).user.avatarUrl;
    const { status, body } = await save(await picture("#16324f"));
    expect(status).toBe(200);
    expect(body.user.avatarUrl).not.toBe(before);
    expect(await stored()).toMatch(/^data:image\/webp/);
    expect((await open(body.user.avatarUrl)).status).toBe(200);
    expect((await open(before)).status).toBe(404);
  });

  it("refuses a file that is not a picture, and can remove the photo", async () => {
    const { status } = await save(`data:image/png;base64,${Buffer.from("not a picture").toString("base64")}`);
    expect(status).toBe(400);
    expect((await save("")).body.user.avatarUrl).toBe("");
    expect(await stored()).toBe("");
  });
});
