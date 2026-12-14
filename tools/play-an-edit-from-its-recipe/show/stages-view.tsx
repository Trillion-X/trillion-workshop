// The full view's stages: the task page's own Now and History (tools/see-what-is-being-worked-on/task-page), mounted over the
// piece's making (play-an-edit.mjs stagesOf answers /stages.json in the task page's data shape). Nothing of the task page is
// copied: this file only hands its mount to the player page, which calls window.mountStages(element, { dataUrl }).
import { mount } from '../../see-what-is-being-worked-on/task-page/show/mount-task-page';

(window as unknown as { mountStages: typeof mount }).mountStages = mount;
