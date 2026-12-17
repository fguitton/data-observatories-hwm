import { createStart } from '@tanstack/react-start';

// The console is a plain client of the facility API: the server renders only the document shell, and every
// route loads its data in the browser with the session cookie. No server functions, no private back door.
export const startInstance = createStart(() => ({ defaultSsr: false }));
