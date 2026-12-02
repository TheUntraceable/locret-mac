import { Check, FolderInput } from 'lucide-react';
import type { ChatSummary, Project } from '../../../shared/types';
import { ICON } from '../components/ui/icon';
import { MenuItem, MenuSeparator, MenuSubmenu } from '../components/ui/menu';
import { useStore } from '../lib/store';
import { moveChat } from '../state/chats';
import { projects } from '../state/projects';

/** The chat menus' Move to project; absent until there is a project to move to. */
export function MoveToProject({ chat }: { chat: ChatSummary }) {
  const items = useStore(projects, (state) => state.items);
  if (items.length === 0) return null;
  const current = chat.projectId ?? null;
  const choose = (project: Project | null) => void moveChat(chat.id, project?.id ?? null, project?.name ?? null);
  return (
    <MenuSubmenu
      label={
        <>
          <FolderInput {...ICON} />
          Move to project
        </>
      }
    >
      {items.map((project) => (
        <MenuItem key={project.id} onClick={() => choose(project)}>
          <Check {...ICON} className={current === project.id ? '' : 'invisible'} />
          <span className="truncate">{project.name}</span>
        </MenuItem>
      ))}
      <MenuSeparator />
      <MenuItem onClick={() => choose(null)}>
        <Check {...ICON} className={current === null ? '' : 'invisible'} />
        No project
      </MenuItem>
    </MenuSubmenu>
  );
}
