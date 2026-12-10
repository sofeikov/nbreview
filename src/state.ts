// The review in progress: the loaded pull request, pending comments and viewed flags. Both the
// text diff and the visual review read from here and react to its change events, so a comment
// made in one view shows up in the other.
//
// Pending comments live in the viewer's pending review on GitHub (as on github.com), not on this
// computer: they survive restarts and other machines, and github.com can add to or submit the
// same review.
import * as vscode from 'vscode';
import type { ReviewSession, NotebookEntry } from './session.ts';
import { parseBody, planComment, replaceBodyText, type GhThreadTarget, type Side } from './core/anchor.ts';
import { planFileComment } from './core/fileComments.ts';
import { isCommentFilter, showsThread, type CommentFilter } from './core/commentFilter.ts';
import { linesText, notebookPlace, previewText, type PendingComment } from './core/pending.ts';
import type { GhThread, ReactionContent } from './github.ts';
import type { ReviewDoc } from './core/reviewDoc.ts';
import type { Finding } from './core/checks.ts';

/** A comment in the pending review, where it sits in the review documents. */
export interface Draft {
  /** GitHub id of the pending comment. */
  key: string;
  nbPath: string;
  side: Side;
  startDocLine: number;
  endDocLine: number;
  /** The reviewer's text, without the cell header and marker. */
  text: string;
  /** Thread id when this comment is a reply rather than the start of a thread. */
  replyTo?: string;
}

/** A new comment on a notebook. */
export type NewComment = Omit<Draft, 'key'>;

/** A new comment on an ordinary file, on 1-based lines of one side of its diff. */
export interface NewFileComment {
  path: string;
  side: Side;
  startLine: number;
  endLine: number;
  text: string;
  /** Thread id when this is a reply. */
  replyTo?: string;
  /** A comment on the file as a whole. */
  wholeFile?: boolean;
}

function isFileComment(c: NewComment | NewFileComment): c is NewFileComment {
  return 'path' in c;
}

export interface ChangeEvent {
  session?: boolean;
  drafts?: boolean;
  threads?: boolean;
  viewed?: boolean;
  /** Which threads are shown changed. */
  filter?: boolean;
  /** The stack the pull request belongs to finished loading in the background. */
  stack?: boolean;
}

export class ReviewState {
  session?: ReviewSession;
  private restorer?: () => Promise<unknown>;
  private restored?: Promise<unknown>;
  /**
   * Settles once the PR that was open before a reload has been loaded again (or failed to). The
   * first read starts loading it.
   */
  get restoring(): Promise<unknown> {
    return (this.restored ??= this.restorer?.() ?? Promise.resolve());
  }

  /** Sets how the PR open before a reload is loaded again; nothing loads it until `restoring` is read. */
  restoreWith(load: () => Promise<unknown>): void {
    this.restorer = load;
  }
  private readonly changed = new vscode.EventEmitter<ChangeEvent>();
  readonly onDidChange = this.changed.event;

  constructor(private readonly ctx: vscode.ExtensionContext) {}

  setSession(session: ReviewSession | undefined): void {
    const filter = this.commentFilter();
    this.session = session;
    // The filter belongs to one pull request, so another one may bring the default back.
    this.changed.fire({ session: true, drafts: true, threads: true, viewed: true, ...(this.commentFilter() !== filter ? { filter: true } : {}) });
    if (session && !session.stack) {
      void session.loadStack().then(stack => {
        if (stack && this.session === session) {
          this.changed.fire({ stack: true });
        }
      });
    }
  }

  prKey(): string {
    const pr = this.session?.pr;
    return pr ? `${pr.owner}/${pr.repo}/${pr.number}` : '';
  }

  entry(nbPath: string): NotebookEntry | undefined {
    return this.session?.notebooks.get(nbPath);
  }

  /** The hygiene checks on a file, or none when the `nbreview.checks` setting is off. */
  findings(path: string): Finding[] {
    const on = vscode.workspace.getConfiguration('nbreview').get<boolean>('checks', true);
    return on && this.session ? this.session.findings(path) : [];
  }

  doc(nbPath: string, side: Side): ReviewDoc | undefined {
    const entry = this.entry(nbPath);
    return entry && (side === 'LEFT' ? entry.base : entry.head);
  }

  // --- Pending comments -------------------------------------------------------------------

  /** Pending comments on notebooks, from the pending review on GitHub. */
  drafts(): Draft[] {
    const out: Draft[] = [];
    for (const p of this.session?.placed ?? []) {
      p.gh.comments.forEach((c, i) => {
        if (c.pending) {
          out.push({
            key: c.id,
            nbPath: p.nbPath,
            side: p.side,
            startDocLine: p.startDocLine ?? p.docLine,
            endDocLine: p.docLine,
            text: parseBody(c.body).text,
            replyTo: i > 0 ? p.gh.id : undefined,
          });
        }
      });
    }
    return out;
  }

  draftsFor(nbPath: string): Draft[] {
    return this.drafts().filter(d => d.nbPath === nbPath);
  }

  /**
   * Every comment in the pending review, on any file, with what it says and where it is: for
   * finding one again. In no particular order; the views sort them in the Review panel's order.
   */
  pendingComments(): PendingComment[] {
    const s = this.session;
    const out: PendingComment[] = [];
    if (!s) {
      return out;
    }
    const add = (gh: GhThread, path: string, where: string, docLine?: PendingComment['docLine']) => {
      gh.comments.forEach((c, i) => {
        if (c.pending) {
          const text = parseBody(c.body).text;
          out.push({ id: c.id, threadId: gh.id, path, where, reply: i > 0, preview: previewText(text), text, docLine });
        }
      });
    };
    for (const p of s.placed) {
      const start = p.startDocLine ?? p.docLine;
      add(p.gh, p.nbPath, notebookPlace(this.doc(p.nbPath, p.side), start, p.docLine), { side: p.side, line: start });
    }
    for (const list of s.fileThreads.values()) {
      for (const f of list) {
        add(f.gh, f.path, f.gh.subjectType === 'FILE' ? 'whole file' : linesText(f.startDocLine ?? f.docLine, f.docLine));
      }
    }
    return out;
  }

  /** Comments in the pending review, on any file. */
  pendingCount(): number {
    return this.session?.pendingCount ?? 0;
  }

  /** Whether the viewer opened the pull request, so can't approve it or request changes. */
  viewerIsAuthor(): boolean {
    return !!this.session?.viewerIsAuthor;
  }

  /** Whether the viewer has a pending review, which GitHub doesn't allow single comments next to. */
  hasPendingReview(): boolean {
    return !!this.session?.pendingReviewId;
  }

  /** Adds a comment or reply to the pending review on GitHub, starting the review if needed. */
  async addDraft(d: NewComment | NewFileComment): Promise<void> {
    const s = this.requireSession();
    const reviewId = s.pendingReviewId ?? (s.pendingReviewId = await s.gh.startPendingReview(s.pr));
    if (d.replyTo) {
      await s.gh.addPendingReply(reviewId, d.replyTo, d.text);
    } else {
      await s.gh.addPendingThread(reviewId, this.target(d));
    }
    await this.reloadThreads();
  }

  /** Changes the text of one of the viewer's comments, pending or published. */
  async editComment(id: string, text: string): Promise<void> {
    const s = this.requireSession();
    const thread = s.allThreads().find(t => t.comments.some(c => c.id === id));
    const comment = thread?.comments.find(c => c.id === id);
    if (!thread || !comment) {
      throw new Error('That comment is no longer on GitHub.');
    }
    let body = text;
    if (thread.comments[0] === comment) {
      // The first comment of a notebook thread made here carries the cell header and marker, and
      // a suggestion in it is written as notebook JSON lines, so it is planned again. An outdated
      // thread's place is only a guess, and one on a generated module isn't a notebook comment:
      // for those only the text changes.
      const placed = s.placed.find(p => p.gh.id === thread.id);
      const replan = placed && !placed.movedFrom && !thread.isOutdated && parseBody(comment.body).marker;
      const plan = replan
        ? this.plan({ nbPath: placed.nbPath, side: placed.side, startDocLine: placed.startDocLine ?? placed.docLine, endDocLine: placed.docLine, text })
        : undefined;
      body = plan?.body ?? replaceBodyText(comment.body, text);
    }
    await s.gh.updateComment(id, body);
    await this.reloadThreads();
  }

  /**
   * Deletes one of the viewer's comments. Deleting the last pending one also discards the then
   * empty review.
   */
  async deleteComment(id: string): Promise<void> {
    const s = this.requireSession();
    const pending = s.allThreads().some(t => t.comments.some(c => c.id === id && c.pending));
    await s.gh.deleteComment(id);
    await this.reloadThreads();
    if (pending && s.pendingReviewId && s.pendingCount === 0) {
      await this.discardReview();
    }
  }

  async setResolved(threadId: string, resolved: boolean): Promise<void> {
    const s = this.requireSession();
    await s.gh.setResolved(threadId, resolved);
    await this.reloadThreads();
  }

  /** Adds or removes the viewer's reaction to a published comment. */
  async react(commentId: string, content: ReactionContent, add: boolean): Promise<void> {
    const s = this.requireSession();
    await s.gh.react(commentId, content, add);
    await this.reloadThreads();
  }

  /** Discards the pending review and all its comments. */
  async discardReview(): Promise<void> {
    const s = this.requireSession();
    if (s.pendingReviewId) {
      await s.gh.deleteReview(s.pendingReviewId);
    }
    await this.reloadThreads();
  }

  /** Where a comment will land on GitHub. */
  plan(d: Pick<Draft, 'nbPath' | 'side' | 'startDocLine' | 'endDocLine' | 'text'>): GhThreadTarget | undefined {
    const entry = this.entry(d.nbPath);
    if (!entry) {
      return undefined;
    }
    return planComment({
      doc: d.side === 'LEFT' ? entry.base : entry.head,
      path: d.nbPath,
      side: d.side,
      startDocLine: d.startDocLine,
      endDocLine: d.endDocLine,
      commentable: entry.commentable,
      text: d.text,
    });
  }

  /** Where a new comment lands on GitHub, with its body. */
  private target(d: NewComment | NewFileComment): GhThreadTarget {
    const s = this.requireSession();
    if (isFileComment(d)) {
      return planFileComment({ ...d, commentable: s.commentable(d.path) });
    }
    const plan = this.plan(d);
    if (!plan) {
      throw new Error('That notebook is no longer in the pull request.');
    }
    return plan;
  }

  /**
   * Posts a comment or a reply to GitHub straight away, outside any review, then reloads the
   * threads so it shows like any other GitHub comment.
   */
  async postSingle(d: NewComment | NewFileComment): Promise<void> {
    const s = this.requireSession();
    if (s.pendingReviewId) {
      throw new Error('You have a pending review. Submit or discard it to post single comments, as on GitHub.');
    }
    if (d.replyTo) {
      const thread = s.allThreads().find(t => t.id === d.replyTo);
      const first = thread?.comments.find(c => c.databaseId !== undefined && !c.pending);
      if (!first?.databaseId) {
        throw new Error('That thread is no longer on the pull request.');
      }
      await s.gh.postSingleReply(s.pr, first.databaseId, d.text);
    } else {
      await s.gh.postSingleComment(s.pr, this.target(d));
    }
    await this.reloadThreads();
  }

  /** The label of a thread made of pending comments: where it is on GitHub. */
  describe(t: GhThread): string {
    if (t.comments.some(c => !c.pending)) {
      return 'Pending reply';
    }
    if (t.subjectType === 'FILE') {
      return `Pending · file comment on ${t.path}`;
    }
    const lines = t.startLine && t.startLine !== t.line ? `L${t.startLine}-${t.line}` : `L${t.line ?? t.originalLine}`;
    return `Pending · line comment → ${t.path} ${lines}`;
  }

  private requireSession(): ReviewSession {
    if (!this.session) {
      throw new Error('No pull request is open.');
    }
    return this.session;
  }

  // --- Which threads are shown --------------------------------------------------------------

  /**
   * All threads, the unresolved ones, or none. A choice is remembered for the pull request it was
   * made on only: hiding comments on one pull request doesn't hide them on the next, which gets
   * the setting's default. (Commands don't write settings: right after an update VS Code may not
   * have registered a new one yet.)
   */
  commentFilter(): CommentFilter {
    const saved = this.ctx.globalState.get<{ pr?: string; filter?: unknown }>('commentFilterFor');
    const chosen = saved && saved.pr === this.prKey() ? saved.filter : vscode.workspace.getConfiguration('nbreview').get('showComments');
    return isCommentFilter(chosen) ? chosen : 'all';
  }

  /** Sets which threads are shown on this pull request; `undefined` goes back to the setting. */
  async setCommentFilter(filter: CommentFilter | undefined): Promise<void> {
    await this.ctx.globalState.update('commentFilterFor', filter ? { pr: this.prKey(), filter } : undefined);
    this.changed.fire({ filter: true });
  }

  shows(thread: GhThread): boolean {
    return showsThread(this.commentFilter(), thread);
  }

  // --- GitHub threads and viewed state ----------------------------------------------------

  async reloadThreads(): Promise<void> {
    if (!this.session) {
      return;
    }
    await this.session.loadThreads();
    this.changed.fire({ threads: true, drafts: true });
  }

  isViewed(path: string): boolean {
    return this.session?.viewed.get(path) ?? false;
  }

  /** Marks files viewed on GitHub. Marking a notebook also marks the modules nbdev generated from it. */
  async setViewed(paths: string[], viewed: boolean): Promise<void> {
    const s = this.session;
    if (!s) {
      return;
    }
    const all = new Set(paths);
    if (vscode.workspace.getConfiguration('nbreview').get<boolean>('markGeneratedFilesViewed', false)) {
      for (const p of paths) {
        for (const generated of s.generatedFrom(p)) {
          all.add(generated);
        }
      }
    }
    // A folder is usually partly viewed already: only the files that change are sent.
    const changing = [...all].filter(p => (s.viewed.get(p) ?? false) !== viewed);
    if (!changing.length) {
      return;
    }
    const previous = new Map(changing.map(p => [p, s.viewed.get(p) ?? false]));
    for (const p of changing) {
      s.viewed.set(p, viewed);
    }
    this.changed.fire({ viewed: true });
    // The checkboxes change at once; the Review panel's progress bar, and for several files a
    // status bar message, show that GitHub hasn't saved them yet.
    const send = () => vscode.window.withProgress({ location: { viewId: 'nbreview.files' } }, () => s.gh.setViewed(s.pr.nodeId, changing, viewed));
    const title = `${viewed ? 'Marking' : 'Unmarking'} ${changing.length} files as viewed`;
    try {
      await (changing.length > 1 ? vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, send) : send());
    } catch (e) {
      for (const [p, v] of previous) {
        s.viewed.set(p, v);
      }
      this.changed.fire({ viewed: true });
      throw e;
    }
  }
}
