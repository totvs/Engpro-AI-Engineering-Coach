/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Analyzer } from '../core/analyzer';
import { ParseResult } from '../core/parser';

class PanelCache {
  private parseResult: ParseResult | undefined;
  private analyzer: Analyzer | undefined;
  private storeCallbacks: ((analyzer: Analyzer) => void)[] = [];

  get result(): ParseResult | undefined { return this.parseResult; }
  get analyzerInstance(): Analyzer | undefined { return this.analyzer; }

  store(result: ParseResult, analyzer: Analyzer): void {
    this.parseResult = result;
    this.analyzer = analyzer;
    // Fire one-shot callbacks registered before this reload completed.
    const cbs = this.storeCallbacks.splice(0);
    for (const cb of cbs) cb(analyzer);
  }

  /**
   * Register a one-shot callback that fires the next time `store()` is called
   * (i.e. when a reload or initial load completes and the analyzer is ready).
   * Used by the sync integration to trigger sync after data is available.
   */
  onNextStore(callback: (analyzer: Analyzer) => void): void {
    this.storeCallbacks.push(callback);
  }

  /** Remove all pending one-shot callbacks (e.g. on panel dispose). */
  clearStoreCallbacks(): void {
    this.storeCallbacks = [];
  }

  clear(): void {
    this.parseResult = undefined;
    this.analyzer = undefined;
  }
}

export const panelCache = new PanelCache();