type Prepare = () => Promise<() => void>;

// The main window has one transport. Settings can unmount during a download,
// so obtain the live player only when installation is about to start.
let prepare: Prepare | undefined;

export function registerUpdatePlayback(handler: Prepare) {
  prepare = handler;
  return () => {
    if (prepare === handler) prepare = undefined;
  };
}

export async function prepareUpdatePlayback(): Promise<() => void> {
  return prepare ? prepare() : () => {};
}
