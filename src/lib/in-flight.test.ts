import { describe, expect, it, vi } from 'vitest';
import { createInFlightRegistry, generationKey } from './in-flight';

describe('createInFlightRegistry (opt-002)', () => {
  it('a duplicate key joins the in-flight task: the task runs once, both callers get its result', async () => {
    const registry = createInFlightRegistry();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const task = vi.fn(async () => {
      await gate;
      return 42;
    });
    const a = registry.run('k', task);
    const b = registry.run('k', task);
    release();
    await expect(a).resolves.toBe(42);
    await expect(b).resolves.toBe(42);
    expect(task).toHaveBeenCalledTimes(1);
    expect(registry.inFlight('k')).toBe(false);
  });

  it('different keys run independently', async () => {
    const registry = createInFlightRegistry();
    const task = vi.fn(async () => 1);
    await Promise.all([registry.run('a', task), registry.run('b', task)]);
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('the entry clears on failure: a later run with the same key starts fresh', async () => {
    const registry = createInFlightRegistry();
    const failing = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(registry.run('k', failing)).rejects.toThrow('boom');
    expect(registry.inFlight('k')).toBe(false);
    const ok = vi.fn(async () => 'recovered');
    await expect(registry.run('k', ok)).resolves.toBe('recovered');
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('a joiner of a failed task receives the same rejection (no silent success)', async () => {
    const registry = createInFlightRegistry();
    const failing = vi.fn(async () => {
      throw new Error('boom');
    });
    const a = registry.run('k', failing);
    const b = registry.run('k', failing);
    await expect(a).rejects.toThrow('boom');
    await expect(b).rejects.toThrow('boom');
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('generationKey shapes: kind, domain, section and mode all separate keys', () => {
    expect(generationKey.full('a.com', 'standard')).not.toBe(generationKey.full('a.com', 'executive'));
    expect(generationKey.section('a.com', 'risks', 'standard')).not.toBe(
      generationKey.section('a.com', 'opportunities', 'standard'),
    );
    expect(generationKey.full('a.com', 'standard')).not.toBe(
      generationKey.allSections('a.com', 'standard'),
    );
  });
});
