import { describe, expect, test } from 'bun:test';
import { flipMachine, isPlaced, moveMachine, placeRest, unplaceMachine, type Machine } from '../src/lib/wallSetup';

const mk = (node: string, code: string): Machine => ({ node, code, hue: 0, outputs: [{ output: `${node}/TOP`, connector: 'TOP' }, { output: `${node}/BOTTOM`, connector: 'BOTTOM' }] });
const a = mk('pc-a', 'A1');
const b = mk('pc-b', 'B1');
const c = mk('pc-c', 'C1');

describe('wall setup puzzle', () => {
  test('an unplaced machine drops in as a stack, top first, from the screen grabbed', () => {
    expect(moveMachine({}, a, null, { c: 2, r: 1 }, 4, 2)).toEqual({ '2:1': 'pc-a/TOP', '2:2': 'pc-a/BOTTOM' });
    // grabbing its bottom screen and dropping it on row 2 puts the top one above
    expect(moveMachine({}, a, 'pc-a/BOTTOM', { c: 3, r: 2 }, 4, 2)).toEqual({ '3:1': 'pc-a/TOP', '3:2': 'pc-a/BOTTOM' });
  });

  test('a machine that would leave the grid does not move', () => {
    expect(moveMachine({}, a, null, { c: 1, r: 2 }, 4, 2)).toBeNull();
    expect(moveMachine({}, a, null, { c: 5, r: 1 }, 4, 2)).toBeNull();
  });

  test('dropping a machine on another of the same shape swaps them', () => {
    const d = { '1:1': 'pc-a/TOP', '1:2': 'pc-a/BOTTOM', '2:1': 'pc-b/TOP', '2:2': 'pc-b/BOTTOM' };
    expect(moveMachine(d, a, 'pc-a/TOP', { c: 2, r: 1 }, 4, 2)).toEqual({ '2:1': 'pc-a/TOP', '2:2': 'pc-a/BOTTOM', '1:1': 'pc-b/TOP', '1:2': 'pc-b/BOTTOM' });
  });

  test('dropping an unplaced machine on a placed one sends that one back to the tray', () => {
    const d = { '1:1': 'pc-a/TOP', '1:2': 'pc-a/BOTTOM' };
    const n = moveMachine(d, b, null, { c: 1, r: 1 }, 4, 2)!;
    expect(n).toEqual({ '1:1': 'pc-b/TOP', '1:2': 'pc-b/BOTTOM' });
    expect(isPlaced(n, a)).toBe(false);
  });

  test('moving to free cells keeps the shape', () => {
    const d = { '1:1': 'pc-a/TOP', '1:2': 'pc-a/BOTTOM' };
    expect(moveMachine(d, a, 'pc-a/BOTTOM', { c: 4, r: 2 }, 4, 2)).toEqual({ '4:1': 'pc-a/TOP', '4:2': 'pc-a/BOTTOM' });
  });

  test('flip swaps top and bottom; unplace empties the cells', () => {
    const d = { '1:1': 'pc-a/TOP', '1:2': 'pc-a/BOTTOM', '2:1': 'pc-b/TOP' };
    expect(flipMachine(d, a)).toEqual({ '1:1': 'pc-a/BOTTOM', '1:2': 'pc-a/TOP', '2:1': 'pc-b/TOP' });
    expect(unplaceMachine(d, a)).toEqual({ '2:1': 'pc-b/TOP' });
  });

  test('place the rest fills free stacks column by column and leaves placed machines alone', () => {
    const d = { '2:1': 'pc-b/TOP', '2:2': 'pc-b/BOTTOM' };
    expect(placeRest(d, [a, b, c], 3, 2)).toEqual({ '1:1': 'pc-a/TOP', '1:2': 'pc-a/BOTTOM', '2:1': 'pc-b/TOP', '2:2': 'pc-b/BOTTOM', '3:1': 'pc-c/TOP', '3:2': 'pc-c/BOTTOM' });
  });
});
