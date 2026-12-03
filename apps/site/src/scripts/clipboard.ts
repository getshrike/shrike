/** Shared clipboard behavior for the site's copy controls. */
export const COPIED_FEEDBACK_MS = 1500;

export const copyToClipboard = async (text: string): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard access can be blocked; leave the value visible to copy by hand.
    return false;
  }
};

export const createFeedback = (show: () => void, reset: () => void) => {
  let timer = 0;
  return () => {
    show();
    window.clearTimeout(timer);
    timer = window.setTimeout(reset, COPIED_FEEDBACK_MS);
  };
};
