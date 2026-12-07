/**
 * RG-0-3 unit tests — GET /-/v1/registry-info env→payload mapping (§7.1).
 * Pure DI wiring: ConfigService is stubbed, no DB, runs without DATABASE_URL.
 */
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { RegistryInfoController } from '../src/modules/registry/registry-info.controller';

async function buildController(values: Record<string, unknown>): Promise<RegistryInfoController> {
  const moduleRef = await Test.createTestingModule({
    controllers: [RegistryInfoController],
    providers: [
      {
        provide: ConfigService,
        useValue: { get: (key: string): unknown => values[key] },
      },
    ],
  }).compile();
  return moduleRef.get(RegistryInfoController);
}

describe('GET /-/v1/registry-info (unit)', () => {
  it('maps appConfig defaults to the §7.1 payload (private packages off)', async () => {
    const controller = await buildController({
      registryName: 'NeoMacros Registry',
      allowPrivatePackages: false,
      maxTarballMb: 10,
      maxFiles: 200,
      maxDependencies: 32,
    });

    expect(controller.registryInfo()).toEqual({
      schema: 1,
      name: 'NeoMacros Registry',
      capabilities: {
        search: true,
        distTags: true,
        deprecate: true,
        privatePackages: false,
      },
      authModes: ['bearer', 'anonymous'],
      limits: { maxTarballMb: 10, maxFiles: 200, maxDependencies: 32 },
    });
  });

  it('reports ALLOW_PRIVATE_PACKAGES=true in capabilities.privatePackages', async () => {
    const controller = await buildController({
      registryName: 'NeoMacros Registry',
      allowPrivatePackages: true,
      maxTarballMb: 10,
      maxFiles: 200,
      maxDependencies: 32,
    });

    const payload = controller.registryInfo();
    expect(payload.capabilities.privatePackages).toBe(true);
  });

  it('maps REGISTRY_NAME and MAX_* overrides through to name/limits', async () => {
    const controller = await buildController({
      registryName: 'My Mirror',
      allowPrivatePackages: true,
      maxTarballMb: 25,
      maxFiles: 111,
      maxDependencies: 7,
    });

    const payload = controller.registryInfo();
    expect(payload.name).toBe('My Mirror');
    expect(payload.limits).toEqual({ maxTarballMb: 25, maxFiles: 111, maxDependencies: 7 });
    // name/limits never affect the capability flags (R-P3: search/deprecate
    // opened with their endpoints; privatePackages follows env)
    expect(payload.capabilities).toEqual({
      search: true,
      distTags: true,
      deprecate: true,
      privatePackages: true,
    });
  });

  it('always advertises schema 1 and both auth modes', async () => {
    const controller = await buildController({
      registryName: 'x',
      allowPrivatePackages: false,
      maxTarballMb: 1,
      maxFiles: 1,
      maxDependencies: 1,
    });

    const payload = controller.registryInfo();
    expect(payload.schema).toBe(1);
    expect(payload.authModes).toEqual(['bearer', 'anonymous']);
  });
});
