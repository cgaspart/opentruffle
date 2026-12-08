import type { BusEvent, MapQueryRequest, MapQueryResult, MapView } from '@opentruffle/shared';
import { AnswerTracker } from './answer';
import type { useMapUi } from './store';

type MapUi = ReturnType<typeof useMapUi.getState>;

export interface MapAskDeps {
  /** Subscribes to every bus event (the app-wide SSE hub); returns the unsubscribe. */
  subscribe: (fn: (e: BusEvent) => void) => () => void;
  post: (body: MapQueryRequest) => Promise<MapQueryResult>;
  ui: () => Pick<MapUi, 'setAsk' | 'setAnswer' | 'clearAsk' | 'closePeek' | 'setSearchOpen'>;
  /** The Map view the question is about (read when asking). */
  view: () => MapView;
  /** Flies to the ask's focus cluster. */
  onFocus: (clusterId: string) => void;
  errorMessage: (e: unknown) => string;
}

/**
 * Ask the map (M6): `POST /map/query`, then highlight the matches, fly to the focus cluster and
 * stream the answer run into the bottom sheet. Only one question is live at a time: asking
 * again, closing the sheet or leaving the view the question was about drops it, and nothing
 * from a dropped question (late events, a late POST answer) reaches the UI again.
 */
export class MapAskSession {
  private live: { stop: () => void } | null = null;

  constructor(private readonly deps: MapAskDeps) {}

  get active(): boolean {
    return this.live !== null;
  }

  async ask(question: string): Promise<void> {
    this.stop();
    const d = this.deps;
    const view = d.view();
    const tracker = new AnswerTracker(question);
    const handle = {
      stop: () => {
        offHub();
        offTracker();
      },
    };
    // Listen before sending: the run can start streaming before the POST returns.
    const offHub = d.subscribe((e) => tracker.push(e));
    const offTracker = tracker.subscribe((s) => {
      if (this.live === handle) d.ui().setAnswer(s);
    });
    this.live = handle;
    const ui = d.ui();
    ui.setAsk([], null, tracker.current);
    ui.closePeek();
    ui.setSearchOpen(false);
    try {
      const res = await d.post({ q: question, view });
      // Dropped, or the view changed under it (its cluster ids belong to the other view).
      if (this.live !== handle || d.view() !== view) return;
      d.ui().setAsk(res.highlight_ids, res.focus_cluster_id, tracker.current);
      if (res.focus_cluster_id) d.onFocus(res.focus_cluster_id);
      if (res.answer_run_id) tracker.setRun(res.answer_run_id);
      else tracker.noRun();
    } catch (e) {
      if (this.live !== handle) return;
      tracker.fail(d.errorMessage(e));
    }
  }

  /** Stops listening to the live question (its answer stays as it is). */
  stop(): void {
    this.live?.stop();
    this.live = null;
  }

  /** Stops the live question and clears its highlights and answer sheet. */
  dismiss(): void {
    this.stop();
    this.deps.ui().clearAsk();
  }
}
