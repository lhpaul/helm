import { describe, expect, it, vi } from 'vitest';
import { announceOwnPush, OwnPushRefusedError } from './code-workspace.js';

describe('announceOwnPush (#175)', () => {
  it('lets the push go on when recording fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      announceOwnPush(
        () => {
          throw new Error('disk full');
        },
        'b',
        'a',
      ),
    ).resolves.toBeUndefined();
    log.mockRestore();
  });

  it('stops the push when the caller refuses it', async () => {
    await expect(
      announceOwnPush(
        () => {
          throw new OwnPushRefusedError('abandoned');
        },
        'b',
        'a',
      ),
    ).rejects.toThrow(OwnPushRefusedError);
  });
});
