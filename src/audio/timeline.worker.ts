import { analyzeMono, type AnalyzeRequest, type AnalyzeResponse } from './timelineCore';

/**
 * 整曲特征分析的 Worker 入口：接一份 mono PCM，算完把特征表传回主线程。
 * 全程纯计算、不用任何定时器，所以页面隐藏时也不会被 Chromium 节流。
 */
const scope = self as unknown as {
  onmessage: ((event: MessageEvent<AnalyzeRequest>) => void) | null;
  postMessage(message: AnalyzeResponse, transfer?: Transferable[]): void;
};

scope.onmessage = (event) => {
  const { mono, sampleRate, duration } = event.data;
  try {
    const tl = analyzeMono(mono, sampleRate, duration, (ratio) => {
      scope.postMessage({ type: 'progress', ratio });
    });
    const data = tl.data.buffer as ArrayBuffer;
    scope.postMessage({
      type: 'done',
      fps: tl.fps,
      frames: tl.frames,
      duration: tl.duration,
      floorDb: tl.floorDb,
      ceilDb: tl.ceilDb,
      data,
    }, [data]);
  } catch {
    scope.postMessage({ type: 'error' });
  }
};
