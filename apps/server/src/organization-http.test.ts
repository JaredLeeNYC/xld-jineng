import { describe, expect, test } from "bun:test";
import { createApp } from "./app";
import { createOrganizationService } from "./organization-service";

const hrSession = {
  accountId: "00000000-0000-4000-8000-000000000001",
  employeeId: "00000000-0000-4000-8000-000000000101",
  employeeNumber: "H0001",
  displayName: "HR",
  departmentId: "00000000-0000-4000-8000-000000000201",
  role: "hr_admin" as const,
  mustChangePassword: false,
};

describe("organization HTTP API", () => {
  test("MES photos stay disabled without a separate key of at least 32 characters", async () => {
    const mesSyncApiKey = crypto.randomUUID();
    for (const lihuaMesPhotoApiKey of [undefined, "x".repeat(31), mesSyncApiKey]) {
      const app = createApp({
        organizationService: {},
        mesSyncApiKey,
        lihuaMesPhotoApiKey,
      } as never);
      const response = await app.handle(
        new Request("http://localhost/api/mes/v1/employees/E0001/photo"),
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { code: "MES_PHOTO_DISABLED" },
      });
    }
  });

  test("photo endpoints require session and password change and reject URL-only uploads", async () => {
    const path = `http://localhost/api/organization/employees/${hrSession.employeeId}/photo`;
    for (const method of ["GET", "PUT", "DELETE"]) {
      const body = new FormData();
      body.set(
        "file",
        new File([new Uint8Array([255, 216, 255])], "a.jpg", { type: "image/jpeg" }),
      );
      const response = await createApp({
        authService: {
          getSession: async () => ({ ok: true, data: { ...hrSession, mustChangePassword: true } }),
        },
        organizationService: {},
      } as never).handle(new Request(path, { method, ...(method === "PUT" ? { body } : {}) }));
      expect(response.status).toBe(403);
    }
    const app = createApp({
      authService: { getSession: async () => ({ ok: true, data: hrSession }) },
      organizationService: {},
    } as never);
    const response = await app.handle(
      new Request(path, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ photoUrl: "https://example.com/photo.png" }),
      }),
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ ok: false });
  });

  test("maps the authenticated actor into organization list and mutation workflows", async () => {
    const calls: string[] = [];
    const app = createApp({
      authService: {
        getSession: async () => ({ ok: true, data: hrSession }),
      },
      organizationService: {
        listEmployees: async (actor: typeof hrSession) => {
          calls.push(`list:${actor.accountId}`);
          return {
            ok: true,
            data: [
              {
                id: hrSession.employeeId,
                employeeNumber: hrSession.employeeNumber,
                displayName: hrSession.displayName,
                departmentId: hrSession.departmentId,
                departmentName: "人力资源部",
                role: hrSession.role,
                active: true,
              },
            ],
          };
        },
        createDepartment: async (actor: typeof hrSession, input: { code: string }) => {
          calls.push(`create:${actor.accountId}:${input.code}`);
          return {
            ok: true,
            data: {
              id: "00000000-0000-4000-8000-000000000301",
              code: "D001",
              name: "人力资源部",
              active: true,
            },
          };
        },
      },
    } as never);

    const listResponse = await app.handle(
      new Request("http://localhost/api/organization/employees", {
        headers: { cookie: "skill_matrix_session=hr-token" },
      }),
    );
    const createResponse = await app.handle(
      new Request("http://localhost/api/organization/departments", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "skill_matrix_session=hr-token",
        },
        body: JSON.stringify({ code: "D001", name: "人力资源部" }),
      }),
    );

    expect(listResponse.status).toBe(200);
    expect(createResponse.status).toBe(200);
    expect(calls).toEqual([`list:${hrSession.accountId}`, `create:${hrSession.accountId}:D001`]);
  });

  test("blocks organization access until the initial password is changed", async () => {
    const response = await createApp({
      authService: {
        getSession: async () => ({
          ok: true,
          data: { ...hrSession, mustChangePassword: true },
        }),
      },
      organizationService: {},
    } as never).handle(
      new Request("http://localhost/api/organization/employees", {
        headers: { cookie: "skill_matrix_session=initial-token" },
      }),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "PASSWORD_CHANGE_REQUIRED" },
    });
  });

  test("returns 403 when a department manager has no department scope", async () => {
    const { departmentId: _departmentId, ...unscopedManager } = {
      ...hrSession,
      role: "department_manager" as const,
    };
    const organizationService = createOrganizationService({
      repository: {
        listEmployees: async () => {
          throw new Error("an unscoped query must not reach the repository");
        },
      } as never,
      passwordHash: async (value) => value,
      temporaryPassword: () => "unused",
      idSource: () => crypto.randomUUID(),
      now: () => new Date("2026-07-28T00:00:00.000Z"),
    });
    const response = await createApp({
      authService: { getSession: async () => ({ ok: true, data: unscopedManager }) },
      organizationService,
    } as never).handle(
      new Request("http://localhost/api/organization/employees", {
        headers: { cookie: "skill_matrix_session=manager-token" },
      }),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
  });

  test("does not expose the department position catalog to an employee", async () => {
    const organizationService = createOrganizationService({
      repository: {
        listPositions: async () => {
          throw new Error("an employee position query must not reach the repository");
        },
      } as never,
      passwordHash: async (value) => value,
      temporaryPassword: () => "unused",
      idSource: () => crypto.randomUUID(),
      now: () => new Date("2026-07-28T00:00:00.000Z"),
    });
    const response = await createApp({
      authService: {
        getSession: async () => ({ ok: true, data: { ...hrSession, role: "employee" as const } }),
      },
      organizationService,
    } as never).handle(
      new Request("http://localhost/api/organization/positions", {
        headers: { cookie: "skill_matrix_session=employee-token" },
      }),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
  });
});
