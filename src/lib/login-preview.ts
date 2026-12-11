/**
 * The small inbox on the login page, and what it does while a visitor watches.
 *
 * The preview is the pitch drawn rather than written: a short queue, a brief
 * landing on one of its rows, and that row sliding to where the brief says it
 * belongs. It is the one thing in Attend that loops, because nobody works
 * under it. The sequence is data here, so the component only steps through it
 * and the loop can be tested without a browser.
 */

export type PreviewPriority = "urgent" | "high" | "normal" | "low";

export type PreviewRow = {
  id: string;
  name: string;
  preview: string;
  priority: PreviewPriority;
  /** The brief's one-line next action once it has landed, or null before then. */
  brief: string | null;
};

/** The queue as it stands before any brief lands: ranked by what is known. */
export const PREVIEW_ROWS: readonly PreviewRow[] = [
  {
    id: "ortega",
    name: "Ruben Ortega",
    preview: "Should I make other plans for Saturday?",
    priority: "high",
    brief: "Confirm the cold-start test, then tell him today.",
  },
  {
    id: "patel",
    name: "Priya Patel",
    preview: "Thanks, I'll pick it up after work.",
    priority: "normal",
    brief: null,
  },
  {
    id: "whitlock",
    name: "Renee Whitlock",
    preview: "Who is your service manager?",
    priority: "normal",
    brief: null,
  },
  {
    id: "delaney",
    name: "Grant Delaney",
    preview: "Fork seal is weeping again.",
    priority: "low",
    brief: null,
  },
];

/**
 * One step of the loop: which row a brief lands on, what it says, and the rank
 * it gives the thread. The order after each step follows from the ranks.
 */
export type PreviewStep = {
  rowId: string;
  priority: PreviewPriority;
  brief: string;
};

export const PREVIEW_STEPS: readonly PreviewStep[] = [
  {
    rowId: "whitlock",
    priority: "urgent",
    brief: "Get the service manager on the warranty claim today.",
  },
  {
    rowId: "delaney",
    priority: "high",
    brief: "Book the comeback and pull the original repair order.",
  },
];

/** How long each step stays on screen before the next brief lands. */
export const PREVIEW_STEP_MS = 2600;

const rank: Record<PreviewPriority, number> = { urgent: 4, high: 3, normal: 2, low: 1 };

/**
 * The queue after the first `completed` steps have landed, in rank order. Ties
 * keep their earlier order, so a row that was not briefed never jumps on its
 * own. Past the last step the loop starts again from the plain queue.
 */
export function previewQueueAfter(completed: number): PreviewRow[] {
  const landed = PREVIEW_STEPS.slice(0, completed % (PREVIEW_STEPS.length + 1));
  const rows = PREVIEW_ROWS.map((row) => {
    const step = landed.find((candidate) => candidate.rowId === row.id);
    return step ? { ...row, priority: step.priority, brief: step.brief } : row;
  });

  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => rank[b.row.priority] - rank[a.row.priority] || a.index - b.index)
    .map(({ row }) => row);
}
