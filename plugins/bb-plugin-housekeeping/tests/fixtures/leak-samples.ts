/**
 * Synthetic thread ids for housekeeping tests. The leak scanner flags any
 * `thr_` id of 6+ characters outside this fixture file, but the script
 * automation protection (spec housekeeping §8) extracts exactly that shape
 * (`thr_[a-z0-9]{6,}`), so its positive samples live here as literals.
 * All values are placeholders (one repeated character), not real threads.
 */
export const SCRIPT_THREAD_INLINE_A = "thr_aaaaaaaaaa";
export const SCRIPT_THREAD_INLINE_B = "thr_bbbbbbbbbb";
export const SCRIPT_THREAD_FROM_FILE = "thr_cccccccccc";
export const SCRIPT_THREAD_DISABLED = "thr_dddddddddd";
export const SCRIPT_THREAD_LOCAL_FILE = "thr_eeeeeeeeee";
export const SCRIPT_THREAD_DUTY = "thr_ffffffffff";
