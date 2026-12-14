/**
 * The name of the owner's main project folder, shown in a few labels and used as the default folder for new tasks.
 *
 * It is configuration: set `DEVFLOW_PROJECT_NAME` where DevFlow is built (next.config.ts hands it to the browser bundle as
 * `NEXT_PUBLIC_DEVFLOW_PROJECT_NAME`). Unset, the labels show only the home folder and new tasks start in it.
 */
export const PROJECT_NAME = process.env.NEXT_PUBLIC_DEVFLOW_PROJECT_NAME?.trim() || '';

/** `<home>/<project>` when a project name is set, else `<home>`. */
export function defaultProjectDir(home: string): string {
  return PROJECT_NAME ? `${home}/${PROJECT_NAME}` : home;
}
