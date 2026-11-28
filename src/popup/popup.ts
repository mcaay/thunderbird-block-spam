// The panel of the toolbar button starts here: first the language chosen in the settings,
// then the panel, which writes all its text while it is built.

import { useStoredLanguage } from "../tb/pageLanguage";

void useStoredLanguage().then(() => import("./main"));
