const GREEN = { bg: "#DEEEDF", color: "#2C6B3C", border: "#BFE0C4" };
const RED = { bg: "#F8DEDB", color: "#B23B30", border: "#F0C2BD" };
const GOLD = { bg: "#F1E4C7", color: "#8A6D2F", border: "#E5D3A3" };
const GREY = { bg: "#E9E9E9", color: "#666666", border: "#D8D8D8" };

// The labels in lib/claimPresentation.ts and lib/trustPresentation.ts.
const VERDICTS = [
  { label: "Well Supported", icon: "✓", ...GREEN, desc: "The pages we read support this claim, including more than one independent source." },
  { label: "Weakly Supported", icon: "!", ...GOLD, desc: "The pages we read support this claim, but several independent sources have not confirmed it." },
  { label: "Contradicted", icon: "✕", ...RED, desc: "The pages we read show this claim is wrong." },
  { label: "Contested", icon: "!", ...GOLD, desc: "Good sources disagree, or the claim is only partly true." },
  { label: "Insufficient Evidence", icon: "○", ...GREY, desc: "The pages we read do not settle this claim. That does not mean it is false." },
  { label: "Expert review pending", icon: "🔍", ...GOLD, desc: "Shown beside a verdict on a sensitive topic, until a qualified reviewer has looked at it." },
  { label: "Expert Verified", icon: "✓", ...GREEN, desc: "A qualified reviewer confirmed this claim against the evidence." },
  { label: "Expert Rejected", icon: "✕", ...RED, desc: "A qualified reviewer found this claim false." },
];

export default function TrustVerdicts() {
  return (
    <section className="px-6 py-16" style={{ background: "#FAF6EE" }}>
      <div className="mx-auto max-w-3xl text-center">
        <p className="mb-3 text-xs font-semibold uppercase tracking-widest" style={{ color: "#8A8272" }}>
          Reading the feed
        </p>
        <h2 className="mb-4 text-2xl font-bold leading-snug sm:text-3xl" style={{ color: "#0D1B2A" }}>
          Every badge means something specific.
        </h2>
        <p className="mx-auto mb-12 max-w-xl text-sm leading-relaxed text-gray-500">
          No vague labels. These are the main ones you&apos;ll see on posts, so you
          know what each verdict rests on.
        </p>
      </div>

      <div className="mx-auto grid max-w-3xl gap-3 sm:grid-cols-2">
        {VERDICTS.map((v) => (
          <div
            key={v.label}
            className="flex items-start gap-3 rounded-xl border p-4"
            style={{ background: "#F5EEE2", borderColor: "#E4E0D4" }}
          >
            <span
              className="mt-0.5 flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full border text-xs font-bold"
              style={{ background: v.bg, color: v.color, borderColor: v.border }}
            >
              {v.icon}
            </span>
            <div>
              <div className="text-sm font-bold" style={{ color: "#0D1B2A" }}>
                {v.label}
              </div>
              <div className="text-xs leading-relaxed text-gray-500">{v.desc}</div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
