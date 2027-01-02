"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import PageWrapper from "@/components/PageWrapper";
import EmptyState from "@/components/EmptyState";
import LoadingSpinner from "@/components/LoadingSpinner";
import Toast from "@/components/Toast";
import ActionIcon from "@/components/ActionIcons";
import ClaimVerdictBadge from "@/components/ClaimVerdictBadge";
import GroundedEvidencePanel from "@/components/GroundedEvidencePanel";
import PostCard, { type Post } from "@/components/PostCard";
import ClaimFollowButton from "@/components/ClaimFollowButton";
import {
  toGroundingSource,
  getIndependenceNotes,
  getClaimTemporalApplicability,
  getUnresolvedEvidenceCaution,
  getConfidenceLevelLabel,
  type ClaimVerdictPresentation,
  type ClaimExplanation,
  type ClaimUncertainty,
  type AssessmentTransition,
} from "@/lib/claimPresentation";
import { api, getErrorMessage } from "@/lib/apiClient";
import { shareClaim } from "@/lib/shareLink";

type PublicEvidenceItem = {
  sourceUrl: string;
  domain: string;
  publisher: string;
  sourceType: string;
  publishedAt: string | null;
  stance: "supports" | "contradicts" | "context" | "unknown";
  evidenceText: string | null;
};

type ClaimSummary = {
  id: string;
  canonicalText: string;
  claimType: string;
  domain: string;
  jurisdiction: string | null;
  temporalScope?: { type: string; value: string | null };
  firstSeenAt: string;
  lastEvaluatedAt: string | null;
};

type CurrentAssessment = {
  assessedAt: string;
  version: number;
  verdict: ClaimVerdictPresentation;
  confidenceLevel: string;
  evidenceSummary: { supportingCount: number; contradictingCount: number; contextCount: number };
  summary: string;
  // P4.4: what changed to reach this version from the one immediately
  // before it - null when there is no prior version to compare against
  // (this is the claim's very first assessment).
  change: AssessmentTransition | null;
};

type HistoryItem = {
  assessedAt: string;
  version: number;
  verdict: ClaimVerdictPresentation;
  confidenceLevel: string;
  supportingCount: number;
  contradictingCount: number;
  change: AssessmentTransition | null;
};

type CommunityContext = {
  relatedPostCount: number;
  contributorCount: number;
  followerCount: number;
  expertReviewedPostCount?: number;
};

type ClaimApiResponse = {
  claim: ClaimSummary;
  assessmentStatus: "available" | "assessment_not_available";
  currentAssessment: CurrentAssessment | null;
  explanation: ClaimExplanation | null;
  uncertainty: ClaimUncertainty | null;
  evidence: { supporting: PublicEvidenceItem[]; contradicting: PublicEvidenceItem[]; context: PublicEvidenceItem[] };
  history: HistoryItem[];
  relatedPosts: Post[];
  follow: { isFollowing: boolean; followerCount: number };
  communityContext: CommunityContext;
};

function formatFollowerCount(count: number): string {
  return count === 1 ? "1 follower" : `${count} followers`;
}

export default function ClaimPageClient({ id }: { id: string }) {
  const router = useRouter();

  const [data, setData] = useState<ClaimApiResponse | null>(null);
  const [message, setMessage] = useState("");
  const [notFound, setNotFound] = useState(false);
  const [loading, setLoading] = useState(true);
  const [evidenceExpanded, setEvidenceExpanded] = useState(false);
  const [historyExpanded, setHistoryExpanded] = useState(false);

  const currentUser =
    typeof window !== "undefined"
      ? JSON.parse(localStorage.getItem("user") || "null")
      : null;

  const fetchClaim = useCallback(async () => {
    setLoading(true);
    setNotFound(false);
    try {
      const res = await api.get(`/claims/${id}`);
      setData(res.data);
    } catch (error: unknown) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (status === 404) {
        setNotFound(true);
      } else {
        setMessage(getErrorMessage(error, "Failed to load claim"));
      }
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void fetchClaim();
  }, [fetchClaim]);

  function updateRelatedPost(postId: string, updater: (post: Post) => Post) {
    setData((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        relatedPosts: prev.relatedPosts.map((post) => (post._id === postId ? updater(post) : post)),
      };
    });
  }

  async function votePost(postId: string, voteType: "accurate" | "inaccurate") {
    try {
      const res = await api.post(`/posts/${postId}/vote`, { voteType });
      updateRelatedPost(postId, (post) => ({ ...post, ...res.data.post }));
    } catch (error: unknown) {
      setMessage(getErrorMessage(error, "Failed to record vote"));
    }
  }

  async function reportPost(postId: string, reason: string) {
    try {
      const res = await api.post("/reports", { postId, reason });
      setMessage(res.data.message || "Report submitted.");
    } catch (error: unknown) {
      setMessage(getErrorMessage(error, "Failed to submit report"));
    }
  }

  // Server mutations are idempotent (ensure-follow/ensure-unfollow), so the
  // count adjustment is tied to an actual local state transition rather
  // than blindly applying +1/-1 to every response - repeating the same
  // mutation must never double-count.
  function handleFollowChange(nextFollowing: boolean) {
    setData((prev) => {
      if (!prev) return prev;
      const wasFollowing = prev.follow.isFollowing;
      if (wasFollowing === nextFollowing) return prev;

      const delta = nextFollowing ? 1 : -1;
      return {
        ...prev,
        follow: {
          isFollowing: nextFollowing,
          followerCount: Math.max(0, prev.follow.followerCount + delta),
        },
      };
    });
  }

  const [reportReasons, setReportReasons] = useState<Record<string, string>>({});

  // P5.1: the external-verification journey should be able to end here,
  // shareable, without depending on a Post existing (PostCard.tsx already
  // has its own, separate handleShareClaim - this is the first direct
  // entry point on the Claim page itself). Reuses the existing
  // shareClaim/buildClaimShareUrl infrastructure verbatim - no new sharing
  // logic.
  async function handleShareClaim() {
    if (!data) return;
    setMessage("");
    const result = await shareClaim({ claimId: id, claimText: data.claim.canonicalText });
    if (result.status === "cancelled") return;
    if (result.message) setMessage(result.message);
  }

  if (notFound) {
    return (
      <PageWrapper title="Claim" subtitle="This claim could not be found.">
        <EmptyState
          title="Claim not found"
          description="This claim may have been removed, or the link may be incorrect."
          action={
            <button onClick={() => router.push("/feed")} className="vv-btn-secondary">
              Back to Feed
            </button>
          }
        />
      </PageWrapper>
    );
  }

  const claim = data?.claim;

  return (
    <PageWrapper
      title={claim?.canonicalText || "Claim"}
      subtitle="What the available evidence currently indicates about this claim, and why."
    >
      <div className="vv-action-row mb-4">
        <button onClick={() => router.push("/feed")} className="vv-btn-secondary">
          Back to Feed
        </button>
        {data && (
          <button onClick={handleShareClaim} className="vv-btn-secondary" data-testid="claim-share-button">
            Share
          </button>
        )}
      </div>

      {message && <Toast message={message} type="info" />}

      {loading && !data ? <LoadingSpinner label="Loading claim..." /> : null}

      {claim && data && (
        <>
          {/* Light metadata */}
          <div className="vv-card p-5 mb-6">
            <div className="flex flex-wrap gap-2 text-xs">
              <span className="vv-verdict-pill vv-verdict-neutral">{claim.domain}</span>
              {claim.jurisdiction && (
                <span className="vv-verdict-pill vv-verdict-neutral">{claim.jurisdiction}</span>
              )}
            </div>
            <p className="mt-3 text-xs text-slate-500">
              First seen {new Date(claim.firstSeenAt).toLocaleDateString()}
              {claim.lastEvaluatedAt
                ? ` · Last assessed ${new Date(claim.lastEvaluatedAt).toLocaleDateString()}`
                : null}
            </p>
          </div>

          {/* Current assessment */}
          <div className="vv-card p-5 mb-6">
            <h3 className="vv-section-title mb-4">Current Assessment</h3>
            {data.assessmentStatus === "available" && data.currentAssessment ? (
              <>
                <div className="mb-3 flex flex-wrap items-center gap-3">
                  <ClaimVerdictBadge verdict={data.currentAssessment.verdict} />
                  <span className="text-xs text-slate-500">
                    {getConfidenceLevelLabel(data.currentAssessment.confidenceLevel)}
                  </span>
                </div>
                <p className="text-sm leading-6 text-veriverse-dark/80">
                  {data.currentAssessment.summary}
                </p>
              </>
            ) : (
              <EmptyState
                title="Assessment pending"
                description="VeriVerse hasn't finished assessing this claim yet. Check back soon."
              />
            )}
          </div>

          {/* Why this assessment - P4.1, subordinate to Current Assessment
              and kept compact: this is Layer 2 explanation (the "why" behind
              the verdict already shown above), never a substitute for
              inspecting the actual evidence below. */}
          {data.explanation && (
            <div className="vv-card p-5 mb-6" data-testid="claim-explanation">
              <h3 className="vv-section-title mb-3">Why this assessment</h3>
              <p className="mb-3 text-sm leading-6 text-veriverse-dark/80">{data.explanation.summary}</p>
              {data.explanation.translation && (
                <p className="mb-3 text-xs leading-5 text-slate-600" data-testid="claim-translation">
                  Translated from {data.explanation.translation.language} to search more sources:{" "}
                  &ldquo;{data.explanation.translation.english}&rdquo;
                </p>
              )}
              {data.explanation.reasons.length > 0 && (
                <ul className="list-disc space-y-1.5 pl-5 text-xs text-slate-600">
                  {data.explanation.reasons.map((reason, index) => (
                    <li key={`${reason.type}-${index}`}>{reason.text}</li>
                  ))}
                </ul>
              )}
              {data.explanation.quotes && (
                <>
                  {data.explanation.quotes.length > 0 && (
                    <ul className="space-y-3" data-testid="claim-judge-quotes">
                      {data.explanation.quotes.map((item, index) => (
                        <li
                          key={`${item.url}-${index}`}
                          className="rounded-2xl border border-veriverse-border bg-white/70 px-3 py-3"
                        >
                          <p className="break-words text-xs italic leading-5 text-veriverse-dark/70">
                            &ldquo;{item.quote}&rdquo;
                          </p>
                          <a
                            href={item.url}
                            target="_blank"
                            rel="noreferrer"
                            className="vv-link-accent mt-1 inline-block break-all text-xs font-medium"
                          >
                            {item.domain}
                          </a>
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="mt-3 text-[11px] text-slate-500">
                    AI wrote this explanation and can make mistakes. Any quotes are copied from the linked pages.
                  </p>
                </>
              )}
            </div>
          )}

          {/* Evidence (collapsible) */}
          <div className="vv-card p-5 mb-6">
            <button
              type="button"
              onClick={() => setEvidenceExpanded((prev) => !prev)}
              aria-expanded={evidenceExpanded}
              aria-controls="claim-evidence-panel"
              className="vv-focus-ring flex w-full items-center justify-between gap-3 rounded-2xl px-2 py-2 text-left transition hover:bg-black/[0.03]"
            >
              <span className="vv-section-title">Evidence</span>
              <ActionIcon
                name="chevronDown"
                className={`text-veriverse-dark/50 transition-transform ${evidenceExpanded ? "rotate-180" : ""}`}
              />
            </button>

            {evidenceExpanded && (
              <div id="claim-evidence-panel" className="mt-3">
                {data.evidence.supporting.length === 0 && data.evidence.contradicting.length === 0 ? (
                  <EmptyState
                    title={data.explanation?.quotes?.length ? "No other sources" : "No evidence yet"}
                    description={
                      data.explanation?.quotes?.length
                        ? "The sentences behind this verdict are shown above."
                        : "No supporting or contradicting sources have been attached to this claim yet."
                    }
                  />
                ) : (
                  (() => {
                    const combinedEvidence = [...data.evidence.supporting, ...data.evidence.contradicting];
                    // Independence is only meaningful relative to the other
                    // sources actually shown here - computed fresh from the
                    // already-public domain field, not the stored
                    // independenceGroup (which is only comparable within a
                    // single grounding run, not across this Claim's full
                    // history). See lib/claimPresentation.ts.
                    const independenceNotes = getIndependenceNotes(combinedEvidence);
                    return (
                      <GroundedEvidencePanel
                        groundingSources={combinedEvidence.map((item, index) =>
                          toGroundingSource(item, independenceNotes[index])
                        )}
                        supportCount={data.evidence.supporting.length}
                        contradictionCount={data.evidence.contradicting.length}
                      />
                    );
                  })()
                )}
              </div>
            )}
          </div>

          {/* Context & Uncertainty - P4.3, subordinate to Current Assessment
              and Why this assessment: this answers "what should I be
              cautious about when interpreting this?" (forward-looking),
              never "why did the assessment come out this way?" (P4.1's job,
              answered above). Temporal applicability lives here rather than
              in the compact Claim-metadata pill row above, since it's itself
              a form of interpretive caution ("this is about a specific past
              period, not necessarily still true today"), not a neutral fact
              like domain/jurisdiction. */}
          {(() => {
            const temporalApplicability = getClaimTemporalApplicability(claim.temporalScope);
            const uncertaintyReasons = data.uncertainty?.reasons ?? [];
            const hasContextEvidence = data.evidence.context.length > 0;
            if (!temporalApplicability && uncertaintyReasons.length === 0 && !hasContextEvidence) {
              return null;
            }
            return (
              <div className="vv-card p-5 mb-6">
                <h3 className="vv-section-title mb-3">Context &amp; Uncertainty</h3>

                {temporalApplicability && (
                  <p
                    className="mb-3 text-sm leading-6 text-veriverse-dark/80"
                    data-testid="claim-temporal-applicability"
                  >
                    {temporalApplicability}
                  </p>
                )}

                {uncertaintyReasons.length > 0 && (
                  <div className="mb-4" data-testid="claim-uncertainty">
                    <p className="mb-2 text-xs font-semibold uppercase tracking-[0.16em] text-veriverse-dark/50">
                      {data.uncertainty?.level}
                    </p>
                    <ul className="list-disc space-y-1.5 pl-5 text-xs text-slate-600">
                      {uncertaintyReasons.map((reason, index) => (
                        <li key={`${reason.type}-${index}`}>{reason.text}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {hasContextEvidence && (
                  <>
                    <p className="mb-3 text-xs text-veriverse-dark/60">
                      These sources relate to the claim but don&rsquo;t clearly support or contradict it.
                    </p>
                    <div className="space-y-3">
                      {data.evidence.context.map((item, index) => {
                        const caution = getUnresolvedEvidenceCaution(item.stance);
                        return (
                          <div
                            key={`${item.sourceUrl}-${index}`}
                            className="rounded-2xl border border-veriverse-border bg-white/70 px-3 py-3 text-sm"
                          >
                            <a
                              href={item.sourceUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="vv-link-accent block font-medium"
                            >
                              {item.publisher || item.domain || "Source"}
                            </a>
                            {caution && (
                              <p className="mt-1 text-[11px] italic text-veriverse-dark/45">{caution}</p>
                            )}
                            {item.evidenceText && (
                              <p className="mt-1 text-xs leading-5 text-veriverse-dark/60 italic">
                                &ldquo;{item.evidenceText}&rdquo;
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            );
          })()}

          {/* Community context - deliberately separate from assessment/
              evidence above: this describes social activity around the
              Claim, never a truth signal. Follow lives here (subscription/
              interest, not evidence) rather than in the Current Assessment
              card. */}
          <div className="vv-card p-5 mb-6" data-testid="claim-community-context">
            <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
              <h3 className="vv-section-title">Community Context</h3>
              <div className="flex flex-col items-end gap-1">
                <ClaimFollowButton
                  claimId={id}
                  isFollowing={data.follow.isFollowing}
                  isLoggedIn={Boolean(currentUser)}
                  onChange={handleFollowChange}
                  onError={setMessage}
                  testId={`claim-follow-${id}`}
                  className="text-xs"
                />
                {data.follow.followerCount > 0 && (
                  <span className="text-xs text-slate-500">
                    {formatFollowerCount(data.follow.followerCount)}
                  </span>
                )}
              </div>
            </div>
            <p className="mb-3 text-xs text-veriverse-dark/60">
              Community activity around this claim is separate from its evidence-based assessment.
            </p>
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-500">
              <span>
                Posts{" "}
                <strong className="text-veriverse-dark">{data.communityContext.relatedPostCount}</strong>
              </span>
              <span title="Distinct authors of Posts linked to this Claim">
                Contributors{" "}
                <strong className="text-veriverse-dark">{data.communityContext.contributorCount}</strong>
              </span>
              <span>
                Followers{" "}
                <strong className="text-veriverse-dark">{data.communityContext.followerCount}</strong>
              </span>
              {data.communityContext.expertReviewedPostCount !== undefined && (
                <span title="Posts linked to this Claim that have completed expert review">
                  Expert-reviewed Posts{" "}
                  <strong className="text-veriverse-dark">
                    {data.communityContext.expertReviewedPostCount}
                  </strong>
                </span>
              )}
            </div>
          </div>

          {/* Assessment history (collapsible) */}
          <div className="vv-card p-5 mb-6">
            <button
              type="button"
              onClick={() => setHistoryExpanded((prev) => !prev)}
              aria-expanded={historyExpanded}
              aria-controls="claim-history-panel"
              className="vv-focus-ring flex w-full items-center justify-between gap-3 rounded-2xl px-2 py-2 text-left transition hover:bg-black/[0.03]"
            >
              <span className="vv-section-title">Assessment History</span>
              <ActionIcon
                name="chevronDown"
                className={`text-veriverse-dark/50 transition-transform ${historyExpanded ? "rotate-180" : ""}`}
              />
            </button>

            {historyExpanded && (
              <div id="claim-history-panel" className="mt-3">
                {data.history.length === 0 ? (
                  <p className="text-sm text-veriverse-dark/70">This is the first assessment.</p>
                ) : (
                  <div className="space-y-2">
                    {/* P4.4: what changed since the last recorded assessment
                        to produce the CURRENT state - shown once, ahead of
                        the historical rows below, so it reads as "how we got
                        here" rather than being folded into the Current
                        Assessment card itself (kept separate per P4.1/P4.3
                        precedent). Absent entirely when there's nothing to
                        compare (e.g. this claim's very first assessment). */}
                    {data.currentAssessment?.change && (
                      <div
                        className="rounded-2xl border border-veriverse-border bg-white/40 px-3 py-2 text-xs text-veriverse-dark/70"
                        data-testid="claim-current-change"
                      >
                        <p className="mb-1 font-semibold uppercase tracking-[0.14em] text-veriverse-dark/40">
                          Since the last recorded assessment
                        </p>
                        <p>{data.currentAssessment.change.summary}</p>
                        {data.currentAssessment.change.changes.length > 0 && (
                          <ul className="mt-1 list-disc space-y-1 pl-4">
                            {data.currentAssessment.change.changes.map((c, i) => (
                              <li key={`${c.type}-${i}`}>{c.text}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}

                    {data.history.map((item, index) => (
                      <div
                        key={`${item.assessedAt}-${index}`}
                        className="rounded-2xl border border-veriverse-border bg-white/60 px-3 py-2 text-sm"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <ClaimVerdictBadge verdict={item.verdict} />
                            <span className="text-xs text-slate-500">
                              {getConfidenceLevelLabel(item.confidenceLevel)}
                            </span>
                          </div>
                          <span className="text-xs text-slate-500">
                            {new Date(item.assessedAt).toLocaleDateString()}
                          </span>
                        </div>
                        {item.change && (
                          <div className="mt-2 text-xs text-veriverse-dark/60" data-testid="claim-history-change">
                            <p>{item.change.summary}</p>
                            {item.change.changes.length > 0 && (
                              <ul className="mt-1 list-disc space-y-1 pl-4">
                                {item.change.changes.map((c, i) => (
                                  <li key={`${c.type}-${i}`}>{c.text}</li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Posts discussing this claim */}
          <div className="vv-card p-5">
            <h3 className="vv-section-title mb-4">Posts Discussing This Claim</h3>
            {data.relatedPosts.length === 0 ? (
              <EmptyState
                title="No posts yet"
                description="No public posts are currently discussing this claim."
              />
            ) : (
              <div className="space-y-4">
                {data.relatedPosts.map((post) => (
                  <PostCard
                    key={post._id}
                    variant="profile-compact"
                    post={post}
                    currentUser={
                      currentUser
                        ? { _id: currentUser._id, username: currentUser.username, role: currentUser.role }
                        : null
                    }
                    currentUserId={currentUser?._id}
                    onVote={(postId, voteType) => votePost(postId, voteType)}
                    onReport={
                      currentUser && currentUser._id !== post.author?._id
                        ? (postId) => reportPost(postId, reportReasons[postId] || "other")
                        : undefined
                    }
                    reportReason={reportReasons[post._id] || "other"}
                    onReportReasonChange={(postId, reason) =>
                      setReportReasons((prev) => ({ ...prev, [postId]: reason }))
                    }
                    onNavigateToProfile={(username) => router.push(`/u/${username}`)}
                  />
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </PageWrapper>
  );
}
