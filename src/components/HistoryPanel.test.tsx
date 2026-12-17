import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { HistoryPanel } from './HistoryPanel';
import { editorStore, __resetEditorStoreForTests } from '../store/editorStore';
import { settingsStore } from '../store/settingsStore';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const labels = () =>
  Array.from(container.querySelectorAll('.history-row-label')).map((el) => el.textContent);
const current = () => container.querySelector('.history-row.current .history-row-label')?.textContent;
const row = (label: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>('.history-row')).find(
    (el) => el.querySelector('.history-row-label')?.textContent === label,
  )!;

function click(el: Element) {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('HistoryPanel', () => {
  beforeEach(() => {
    __resetEditorStoreForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(<HistoryPanel />));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function edit(label: string, captionText: string) {
    act(() => {
      editorStore.getState().transact(label, (draft) => {
        draft.captions.push({ id: captionText, startSec: 0, endSec: 1, text: captionText });
      });
    });
  }

  it('lists one labelled row per step and highlights the current one', () => {
    expect(labels()).toEqual(['Opened project']);
    expect(current()).toBe('Opened project');
    edit('Add caption', 'a');
    edit('Add second caption', 'b');
    act(() => {
      settingsStore.getState().setExportSettings({ ...settingsStore.getState().exportSettings, filename: 'other.mp4' });
    });
    expect(labels()).toEqual(['Opened project', 'Add caption', 'Add second caption', 'Change export settings']);
    expect(current()).toBe('Change export settings');
  });

  it('jumps to a step on click, and back again', () => {
    edit('Add caption', 'a');
    edit('Add second caption', 'b');
    edit('Add third caption', 'c');
    click(row('Add caption'));
    expect(editorStore.getState().captions.map((c) => c.id)).toEqual(['a']);
    expect(current()).toBe('Add caption');
    expect(row('Add third caption').className).toContain('history-row-undone');
    click(row('Add third caption'));
    expect(editorStore.getState().captions.map((c) => c.id)).toEqual(['a', 'b', 'c']);
    click(row('Opened project'));
    expect(editorStore.getState().captions).toEqual([]);
    expect(current()).toBe('Opened project');
  });

  it('a new edit after jumping back drops the redoable rows', () => {
    edit('Add caption', 'a');
    edit('Add second caption', 'b');
    click(row('Add caption'));
    edit('Branch', 'x');
    expect(labels()).toEqual(['Opened project', 'Add caption', 'Branch']);
  });
});
