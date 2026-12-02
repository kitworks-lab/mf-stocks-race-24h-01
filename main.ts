import { runBars } from './vendor/makefun-bars.ts';
import { TradingEngine } from './src/engine.ts';

const engine = new TradingEngine();

await runBars({
  onHello(state) {
    engine.onHello(state);
  },
  onBatch(state, batch) {
    return engine.onBatch(state, batch);
  },
});
