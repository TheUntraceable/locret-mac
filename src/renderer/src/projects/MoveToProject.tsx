import { FolderInput } from 'lucide-react';
import type { ChatSummary, Project } from '../../../shared/types';
import type { MenuEntry } from '../components/ui/menu-entries';
import { useStore } from '../lib/store';
import { moveChat } from '../state/chats';
import { projects } from '../state/projects';

/** The chat menus' Move to project; absent until there is a project to move to. */
export function useMoveToProject(chat: ChatSummary | null): MenuEntry | null {
  const items = useStore(projects, (state) => state.items);
  if (!chat || items.length === 0) return null;
  const current = chat.projectId ?? null;
  const choose = (project: Project | null) => void moveChat(chat.id, project?.id ?? null, project?.name ?? null);
  return {
    label: 'Move to project',
    icon: FolderInput,
    submenu: [
      ...items.map((project) => ({
        label: project.name,
        checked: current === project.id,
        onSelect: () => choose(project),
      })),
      'separator',
      { label: 'No project', checked: current === null, onSelect: () => choose(null) },
    ],
  };
}
