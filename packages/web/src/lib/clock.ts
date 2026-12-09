// The offset between the server's clock and this device's clock. A phone's clock can be seconds off,
// so countdowns use server deadlines corrected by this offset (see TableViewMessage.serverNow).

export class ServerClock {
  private offset = 0;

  constructor(private readonly deviceNow: () => number = Date.now) {}

  /** Call with `serverNow` from every tableView/playerView message: offset = serverNow - device now. */
  sync(serverNow: number): void {
    this.offset = serverNow - this.deviceNow();
  }

  /** server time minus device time, in ms (0 until the first sync). */
  get offsetMs(): number {
    return this.offset;
  }

  /** The server's current time, estimated from the device clock. */
  now(): number {
    return this.deviceNow() + this.offset;
  }

  /** Milliseconds until a server deadline (like turnEndsAt), never below 0. */
  timeLeft(serverDeadline: number): number {
    return Math.max(0, serverDeadline - this.now());
  }
}
