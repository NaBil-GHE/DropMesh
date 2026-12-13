/**
 * Screen Wake Lock controller: prevents mobile screens from sleeping and
 * dropping WebRTC DataChannels during active file transfers.
 */

export class WakeLockController {
  private sentinel: WakeLockSentinel | null = null;
  private wanted = false;

  async setActive(active: boolean): Promise<boolean> {
    this.wanted = active;
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return false;

    if (active) {
      if (this.sentinel && !this.sentinel.released) return true;
      try {
        this.sentinel = await navigator.wakeLock.request('screen');
        return true;
      } catch {
        return false;
      }
    } else {
      if (this.sentinel && !this.sentinel.released) {
        await this.sentinel.release().catch(() => {});
      }
      this.sentinel = null;
      return false;
    }
  }

  async handleVisibilityChange(): Promise<void> {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'visible' && this.wanted) {
      await this.setActive(true);
    }
  }
}
