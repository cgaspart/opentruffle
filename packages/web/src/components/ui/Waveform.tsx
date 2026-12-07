import { useEffect, useRef } from 'react';

/**
 * Live waveform for dictation. Bars are drawn on a canvas from `levels()` each frame; the mean
 * level is also published as `--voice-level` so the gradient canvas can swell with the voice.
 */
export function Waveform({ levels, className }: { levels: () => number[]; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    let raf = 0;
    const root = document.documentElement;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      const ls = levels();
      const recent = ls.slice(-6);
      const mean = recent.reduce((a, b) => a + b, 0) / Math.max(1, recent.length);
      root.style.setProperty('--voice-level', mean.toFixed(3));
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const n = ls.length;
      const gap = 3;
      const bw = Math.max(2, (w - gap * (n - 1)) / n);
      const grad = ctx.createLinearGradient(0, 0, w, 0);
      const cs = getComputedStyle(root);
      grad.addColorStop(0, cs.getPropertyValue('--peach').trim() || '#ffb48c');
      grad.addColorStop(0.5, cs.getPropertyValue('--rose').trim() || '#f08cb4');
      grad.addColorStop(1, cs.getPropertyValue('--violet').trim() || '#8f7df2');
      ctx.fillStyle = grad;
      for (let i = 0; i < n; i++) {
        const v = ls[i] ?? 0;
        const bh = Math.max(3, v * h * 0.95);
        const x = i * (bw + gap);
        const y = (h - bh) / 2;
        const r = Math.min(bw / 2, bh / 2);
        ctx.beginPath();
        ctx.roundRect(x, y, bw, bh, r);
        ctx.fill();
      }
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      root.style.setProperty('--voice-level', '0');
    };
  }, [levels]);
  return <canvas ref={ref} className={className} aria-hidden="true" tabIndex={-1} data-testid="waveform" />;
}
