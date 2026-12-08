import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  /** A new value (the card's `updated_at`) gives a corrected copy of the card another try. */
  resetKey: unknown;
  fallback: ReactNode;
  children: ReactNode;
}

/**
 * Contains a render error to one card. Card data is written by proactive runs (which outside
 * content can steer), and a value can pass its schema yet still fail to render; without this the
 * error would reach the router's error screen and take all of Home with it.
 */
export class CardBoundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('A Home card failed to render', error, info.componentStack);
  }

  override componentDidUpdate(prev: Props): void {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
