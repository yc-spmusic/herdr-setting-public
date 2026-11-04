// Projects: the sidebar of saved projects, and (opened as overlays with
// props.view) its menu, launcher and edit dialogs. Data: studio/*.json.

import { View } from "gpui-kit";
import { props } from "herdr";
import { Sidebar } from "./sidebar.js";
import { Menu } from "./menu.js";
import { Launcher } from "./launcher.js";
import { Edit } from "./edit.js";
import { Add } from "./add.js";

const VIEWS = { menu: Menu, launcher: Launcher, edit: Edit, env: Edit, add: Add };

export default class Projects extends View {
  init(_props, cx) {
    this.view = new (VIEWS[props()?.view] ?? Sidebar)();
    this.view.init(cx);
  }

  render(cx) {
    return this.view.render(cx);
  }
}
