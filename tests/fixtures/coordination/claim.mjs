// Deliberate race for the two-member regression exercise. Never used at runtime.
export class Claim {
  owner = null
  async take(id) {
    if (this.owner !== null) return false
    await Promise.resolve()
    this.owner = id
    return true
  }
}
