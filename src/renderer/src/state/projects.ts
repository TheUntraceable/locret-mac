import type { Id, Project, ProjectChanged, ProjectPatch } from '../../../shared/types';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { createStore } from '../lib/store';
import { chats, forgetProjectChats, loadProjectChats } from './chats';
import { expandProject, openChat, ui } from './ui';

interface ProjectsState {
  status: 'loading' | 'ready' | 'error';
  error: string | null;
  /** By name, as main lists them. */
  items: Project[];
}

export const projects = createStore<ProjectsState>({ status: 'loading', error: null, items: [] });

const byName = (a: Project, b: Project) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.createdAt - b.createdAt;

/** Puts a project in the list, or takes it out when `project` is null, keeping main's order. */
export function placeProject(items: Project[], projectId: Id, project: Project | null): Project[] {
  const rest = items.filter((item) => item.id !== projectId);
  return project ? [...rest, project].sort(byName) : rest;
}

/** Projects, then the first page of each one's chats, so they are there the moment a project is opened. */
export async function loadProjects() {
  try {
    const items = await call('projects:list');
    projects.set({ status: 'ready', error: null, items });
    await Promise.all(items.map((project) => loadProjectChats(project.id)));
  } catch (error) {
    projects.set((state) => ({ ...state, status: 'error', error: errorMessage(error) }));
  }
}

/** A fresh count of a project's chats, for a question that states it. */
export async function refreshProjects() {
  try {
    projects.set({ status: 'ready', error: null, items: await call('projects:list') });
  } catch {
    // The count already shown stands.
  }
}

export function applyProjectChanged(event: ProjectChanged) {
  projects.set((state) => ({ ...state, items: placeProject(state.items, event.projectId, event.project) }));
  if (event.change !== 'deleted') return;
  forgetProjectChats(event.projectId);
  expandProject(event.projectId, false);
  const { route, lastChat } = ui.get();
  if (route.name === 'project' && route.projectId === event.projectId) {
    openChat(lastChat && chats.get().byId[lastChat] ? lastChat : null);
  }
}

export async function createProject(name: string): Promise<Project | null> {
  try {
    const project = await call('projects:create', { name });
    applyProjectChanged({ projectId: project.id, change: 'created', project });
    void loadProjectChats(project.id);
    return project;
  } catch (error) {
    toast('Couldn’t create the project.', { description: errorMessage(error), tone: 'danger' });
    return null;
  }
}

export async function updateProject(projectId: Id, patch: ProjectPatch): Promise<boolean> {
  try {
    const project = await call('projects:update', { projectId, patch });
    applyProjectChanged({ projectId, change: 'updated', project });
    return true;
  } catch (error) {
    toast(patch.name !== undefined ? 'Couldn’t rename the project.' : 'Couldn’t save the instructions.', {
      description: errorMessage(error),
      tone: 'danger',
    });
    return false;
  }
}

export async function deleteProject(projectId: Id, deleteChats: boolean) {
  try {
    await call('projects:delete', { projectId, deleteChats });
    applyProjectChanged({ projectId, change: 'deleted', project: null });
    toast(deleteChats ? 'Project and its chats deleted.' : 'Project deleted. Its chats are in Recents.');
  } catch (error) {
    toast('Couldn’t delete the project.', { description: errorMessage(error), tone: 'danger' });
    throw error;
  }
}
