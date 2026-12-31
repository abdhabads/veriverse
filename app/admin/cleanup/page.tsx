"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import LoadingSpinner from "@/components/LoadingSpinner";
import PageWrapper from "@/components/PageWrapper";
import Toast from "@/components/Toast";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { usePageState } from "@/hooks/usePageState";
import { useProtectedRolePage } from "@/hooks/useProtectedRolePage";
import { fetchCleanup, runCleanup } from "@/lib/adminClient";
import { getErrorMessage } from "@/lib/apiClient";

type LockedVoter = { _id: string; username: string; riskScore: number; moderationStatus?: string };
type OldFlag = { _id: string; content: string; createdAt: string; author?: { username?: string } | null };
type Kind = "users" | "posts";

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export default function AdminCleanupPage() {
  const router = useRouter();
  const { loading, setLoading, message, messageType, showError, showSuccess, clearMessage } = usePageState();
  const [voters, setVoters] = useState<LockedVoter[]>([]);
  const [flags, setFlags] = useState<OldFlag[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [picked, setPicked] = useState<Record<Kind, string[]>>({ users: [], posts: [] });
  const [confirming, setConfirming] = useState<Kind | null>(null);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      const data = await fetchCleanup();
      setVoters(data.lockedVoters);
      setFlags(data.oldFlags);
      setPicked({ users: [], posts: [] });
      setLoaded(true);
    } catch (error) {
      setLoaded(false);
      showError(getErrorMessage(error, "Failed to load the clean-up list"));
    } finally {
      setLoading(false);
    }
  }, [setLoading, showError]);

  useProtectedRolePage("admin", load);

  async function apply(kind: Kind) {
    try {
      const data = await runCleanup(kind === "users" ? { userIds: picked.users } : { postIds: picked.posts });
      setConfirming(null);
      await load();
      showSuccess(
        kind === "users" ? `${count(data.unlocked, "account")} can vote again.` : `${count(data.cleared, "flag")} cleared.`
      );
    } catch (error) {
      setConfirming(null);
      showError(getErrorMessage(error, "The clean-up didn't finish. Refresh to see what is left."));
    }
  }

  const toggle = (kind: Kind, id: string) =>
    setPicked((old) => ({
      ...old,
      [kind]: old[kind].includes(id) ? old[kind].filter((item) => item !== id) : [...old[kind], id],
    }));

  function section(
    kind: Kind,
    title: string,
    about: string,
    none: string,
    action: string,
    items: { id: string; title: string; detail: string }[]
  ) {
    const chosen = picked[kind];
    const all = items.length > 0 && chosen.length === items.length;
    return (
      <section className="vv-card mb-6 p-5" data-testid={`cleanup-${kind}`}>
        <h2 className="vv-section-title mb-2">
          {title} ({items.length})
        </h2>
        <p className="mb-4 text-sm leading-6 text-slate-600">{items.length ? about : none}</p>
        {items.length > 0 && (
          <>
            <ul className="mb-4 divide-y divide-slate-200">
              {items.map((item) => (
                <li key={item.id}>
                  <label className="flex min-h-11 cursor-pointer items-start gap-3 py-3">
                    <input
                      type="checkbox"
                      className="mt-1 h-5 w-5 shrink-0"
                      checked={chosen.includes(item.id)}
                      onChange={() => toggle(kind, item.id)}
                    />
                    <span className="min-w-0">
                      <span className="block break-words font-medium text-veriverse-dark">{item.title}</span>
                      <span className="block text-sm text-slate-600">{item.detail}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="vv-btn-secondary"
                onClick={() => setPicked((old) => ({ ...old, [kind]: all ? [] : items.map((item) => item.id) }))}
              >
                {all ? "Select none" : "Select all"}
              </button>
              <button
                type="button"
                className="vv-btn-primary"
                disabled={chosen.length === 0}
                onClick={() => {
                  clearMessage();
                  setConfirming(kind);
                }}
              >
                {action} ({chosen.length})
              </button>
            </div>
          </>
        )}
      </section>
    );
  }

  return (
    <PageWrapper title="Clean-up" subtitle="Review and undo what two old rules left behind. Nothing changes until you confirm.">
      {message && <Toast message={message} type={messageType} />}
      <div className="mb-6 flex flex-wrap gap-2">
        <button onClick={() => router.push("/admin")} className="vv-btn-secondary">
          Back to Admin
        </button>
        <button onClick={load} disabled={loading} className="vv-btn-secondary">
          Refresh
        </button>
      </div>

      {loading ? (
        <LoadingSpinner label="Loading the clean-up list..." />
      ) : loaded ? (
        <>
          {section(
            "users",
            "Locked out of voting",
            "These accounts can't vote because their risk score is 10 or more. Only repeat votes raise that score, and until 31 December 2026 the site didn't show people they had already voted.",
            "Nobody is locked out of voting.",
            "Let them vote",
            voters.map((user) => ({
              id: user._id,
              title: user.username,
              detail: `Risk score ${user.riskScore}. Account ${user.moderationStatus || "active"}.`,
            }))
          )}
          {section(
            "posts",
            "Old flags on harmless posts",
            "The AI called these posts safe and no source contradicts them. They were flagged only because no evidence was found. Posts flagged by a moderator, or with an open report, are not listed.",
            "No old flags are left.",
            "Clear flags",
            flags.map((post) => ({
              id: post._id,
              title: post.content,
              detail: `${post.author?.username || "Deleted account"}, ${new Date(post.createdAt).toLocaleDateString("en-GB")}`,
            }))
          )}
        </>
      ) : null}

      <ConfirmDialog
        open={confirming !== null}
        title={
          confirming === "users"
            ? `Let ${count(picked.users.length, "account")} vote again?`
            : `Clear ${count(picked.posts.length, "flag")}?`
        }
        description={
          confirming === "users"
            ? "Their risk score goes back to 0. This is recorded in the audit log."
            : "The posts will no longer show as flagged. Votes stay as they are. This is recorded in the audit log."
        }
        confirmLabel={confirming === "users" ? "Let them vote" : "Clear flags"}
        onConfirm={() => apply(confirming!)}
        onCancel={() => setConfirming(null)}
      />
    </PageWrapper>
  );
}
