import { ipcMain } from 'electron';
import {
  validateLaunchProfileCopyRequest,
  validateLaunchProfileCreateRequest,
  validateLaunchProfileDeleteRequest,
  validateLaunchProfileIdRequest,
  validateLaunchProfileUpdateRequest
} from '../../../../src/desktop/ipcValidation.js';
import {
  applyProfileToInstance,
  createProfile,
  deleteProfile,
  duplicateProfile,
  readLaunchProfileStore,
  setDefaultProfile,
  updateProfile
} from '../../../../src/launcher/launchProfileManager.js';
import type { MainIpcContext } from '../main.js';

export function registerLauncherProfilesIpc(ctx: MainIpcContext): void {
  const {
    broadcastStatus,
    launchProfilesPath,
    launcherInstancesPath,
    launcherSettingsPath,
    withTrustedMainWindowIpcResult
  } = ctx;

  ipcMain.handle('launcher:profiles:list', async (event) =>
    withTrustedMainWindowIpcResult(event, () => readLaunchProfileStore(launchProfilesPath))
  );
  ipcMain.handle('launcher:profiles:get', async (event, payload: unknown) =>
    withTrustedMainWindowIpcResult(event, async () => {
      const request = validateLaunchProfileIdRequest(payload);
      const store = await readLaunchProfileStore(launchProfilesPath);
      const profile = store.profiles.find((item) => item.id === request.id);
      if (!profile) throw new Error(`launch profile not found: ${request.id}`);
      return profile;
    })
  );
  ipcMain.handle('launcher:profiles:create', async (event, payload: unknown) =>
    withTrustedMainWindowIpcResult(event, () =>
      createProfile(launchProfilesPath, validateLaunchProfileCreateRequest(payload))
    )
  );
  ipcMain.handle('launcher:profiles:update', async (event, payload: unknown) =>
    withTrustedMainWindowIpcResult(event, () => {
      const request = validateLaunchProfileUpdateRequest(payload);
      return updateProfile(launchProfilesPath, request.id, request.patch);
    })
  );
  ipcMain.handle('launcher:profiles:copy', async (event, payload: unknown) =>
    withTrustedMainWindowIpcResult(event, () => {
      const request = validateLaunchProfileCopyRequest(payload);
      return duplicateProfile(launchProfilesPath, request.sourceId, {
        id: request.id,
        name: request.name
      });
    })
  );
  ipcMain.handle('launcher:profiles:delete', async (event, payload: unknown) =>
    withTrustedMainWindowIpcResult(event, () => {
      const request = validateLaunchProfileDeleteRequest(payload);
      return deleteProfile(launchProfilesPath, request.id, { confirm: request.confirm });
    })
  );
  ipcMain.handle('launcher:profiles:setDefault', async (event, payload: unknown) =>
    withTrustedMainWindowIpcResult(event, () => {
      const request = validateLaunchProfileIdRequest(payload);
      return setDefaultProfile(launchProfilesPath, request.id);
    })
  );
  ipcMain.handle('launcher:profiles:apply', async (event, payload: unknown) =>
    withTrustedMainWindowIpcResult(event, () =>
      ctx.fullLauncher.withAccountMutation(async () => {
        const request = validateLaunchProfileIdRequest(payload);
        const result = await applyProfileToInstance({
          profilePath: launchProfilesPath,
          launcherSettingsPath,
          metadataPath: launcherInstancesPath,
          profileId: request.id
        });
        await broadcastStatus();
        return result;
      })
    )
  );
}
