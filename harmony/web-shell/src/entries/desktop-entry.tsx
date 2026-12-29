// HarmonyOS 2in1 / wide shell: reuses `desktop/src/main.tsx` verbatim (desktop UI + full @web pages).
import '../../../../desktop/src/main.tsx';
import '../harmony-desktop.css';
import { installHarmonyShortcuts } from '../harmony-shortcuts';
import { installHarmonyWindowDrag } from '../harmony-window-drag';

installHarmonyShortcuts();
installHarmonyWindowDrag();
