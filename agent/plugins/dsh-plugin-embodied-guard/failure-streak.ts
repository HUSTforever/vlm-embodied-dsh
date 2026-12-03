/** Consecutive outcomes of physical skill attempts in one DSH agent. */
export class FailureStreak {
  private lastFailure?: string
  private count = 0

  blocked(signature: string): boolean {
    return signature === this.lastFailure && this.count >= 3
  }

  record(signature: string, failed: boolean): void {
    if (!failed) {
      this.lastFailure = undefined
      this.count = 0
      return
    }
    this.count = signature === this.lastFailure ? this.count + 1 : 1
    this.lastFailure = signature
  }
}
