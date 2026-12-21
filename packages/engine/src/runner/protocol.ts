import type { CommandApprovalRequest, ExecutionEvent, ExecutionJob, ExecutionOutcome } from '@devos/shared';

/**
 * Line-delimited JSON protocol between the backend (parent) and a sandboxed
 * runner (child process or Docker container).
 *
 * parent -> child (stdin):  job, approval_response, cancel
 * child -> parent (stdout): event, approval_request, outcome
 *
 * Secrets such as the git token travel inside the `job` message on stdin,
 * never on the command line or in container metadata.
 */
export type ParentMessage =
  | { type: 'job'; job: ExecutionJob }
  | { type: 'approval_response'; id: string; approved: boolean }
  | { type: 'cancel'; reason?: 'cancel' | 'pause' };

export type ChildMessage =
  | { type: 'event'; event: ExecutionEvent }
  | { type: 'approval_request'; id: string; request: CommandApprovalRequest }
  | { type: 'outcome'; outcome: ExecutionOutcome };

export const PROTOCOL_PREFIX = '@@devos ';

export function encode(msg: ParentMessage | ChildMessage): string {
  return PROTOCOL_PREFIX + JSON.stringify(msg) + '\n';
}

/** Splits a byte stream into protocol messages; other lines (stray logs) go to `onOther`. */
export function lineDecoder<T>(onMessage: (m: T) => void, onOther: (line: string) => void = () => undefined) {
  let buf = '';
  return (chunk: Buffer | string) => {
    buf += chunk.toString();
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (!line) continue;
      if (line.startsWith(PROTOCOL_PREFIX)) {
        try {
          onMessage(JSON.parse(line.slice(PROTOCOL_PREFIX.length)) as T);
        } catch {
          onOther(line);
        }
      } else onOther(line);
    }
  };
}
