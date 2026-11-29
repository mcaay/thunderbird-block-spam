// Moving messages with their read state. Thunderbird keeps the read state when it moves a
// message, and the moved copy has a new id, so the state is set before the move. Thunderbird
// does the same when it marks spam read and moves it.

import type { MailPort } from "./ports";
import type { FolderRef, MessageInfo } from "./types";

/** Thrown by moveMessages when `proceed` answers false: the messages were not moved, and their read state is as it was. */
export class MoveCancelled extends Error {
  constructor() {
    super("The move was not made: the decision is no longer wanted.");
    this.name = "MoveCancelled";
  }
}

/**
 * Moves messages to a folder. With `read` given, the messages whose read state differs get it
 * first, and their old one back when the move fails. A read state that cannot be set does not
 * stop the move. Returns the ids whose read state was changed. Rejects when the move fails.
 * `proceed`, when given, is asked right before each change to the messages (the read state, the move); when it
 * answers false, nothing more changes, a read state changed already is set back, and the call rejects with
 * MoveCancelled.
 */
export async function moveMessages(
  mail: MailPort,
  messages: readonly MessageInfo[],
  target: FolderRef,
  read: boolean | null,
  proceed?: () => boolean | Promise<boolean>,
): Promise<Set<number>> {
  const changing = read === null ? [] : messages.filter((message) => message.read !== read).map((message) => message.id);
  if (changing.length > 0 && proceed !== undefined && !(await proceed())) {
    throw new MoveCancelled();
  }
  const changed = read === null || changing.length === 0 ? [] : await mail.setRead(changing, read).catch(() => []);
  const restore = async (): Promise<void> => {
    if (read !== null && changed.length > 0) {
      await mail.setRead(changed, !read).catch(() => []);
    }
  };
  if (proceed !== undefined && !(await proceed())) {
    await restore();
    throw new MoveCancelled();
  }
  try {
    await mail.move(
      messages.map((message) => message.id),
      target,
    );
  } catch (error) {
    await restore();
    throw error;
  }
  return new Set(changed);
}
