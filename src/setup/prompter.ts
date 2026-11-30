/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * The wizard's interaction contract — deliberately dependency-free so both the
 * wizard (which pulls heavy Spanner modules) and the CLI adapter can import the
 * `CANCEL` sentinel and `Prompter` type statically, without either dragging in
 * the other's dependencies. `CANCEL` is a `unique symbol` so `=== CANCEL`
 * narrows a `string | typeof CANCEL` result cleanly in the wizard.
 */

export const CANCEL: unique symbol = Symbol('spannercg.setup.cancel');

export interface SelectOption { value: string; label: string; hint?: string; }

/** The subset of an interactive prompt library the wizard needs. Every method
 *  may resolve to CANCEL (operator hit Ctrl-C / Esc). */
export interface Prompter {
  intro(message: string): void;
  outro(message: string): void;
  note(message: string, title?: string): void;
  info(message: string): void;
  error(message: string): void;
  select(opts: { message: string; options: SelectOption[] }): Promise<string | typeof CANCEL>;
  text(opts: { message: string; initialValue?: string; placeholder?: string }): Promise<string | typeof CANCEL>;
  confirm(opts: { message: string; initialValue?: boolean }): Promise<boolean | typeof CANCEL>;
  /** Run `work` under a spinner showing `start`. */
  task<T>(start: string, work: () => Promise<T>): Promise<T>;
}
