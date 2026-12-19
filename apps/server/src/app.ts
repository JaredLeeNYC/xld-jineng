import { authorizedPreviewResponse } from "./office-preview";
import {
  failure,
  maximumPasswordLength,
  minimumPasswordLength,
  success,
  type ReadinessProbe,
} from "@jineng/skill-matrix-shared";
import { cors } from "@elysiajs/cors";
import { openapi } from "@elysiajs/openapi";
import { Elysia, t } from "elysia";
import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { AuthHttpService } from "./auth-contract";
import type { SessionView } from "./auth-contract";
import { createEmployeeExport, parseEmployeeWorkbook } from "./organization-excel";
import type { OrganizationService } from "./organization-service";
import { parseSkillBaselineWorkbook } from "./skill-excel";
import type { SkillService } from "./skill-service";
import type { MaterialService } from "./material-service";
import type { TrainingService } from "./training-service";
import type { TrainingExamService } from "./training-exam-service";
import type { AssessmentService } from "./assessment-service";
import type { NotificationService } from "./notification-service";
import type { ReportService } from "./report-service";
import { createReportWorkbook } from "./report-excel";
import type { AuditService } from "./audit-service";
import type { TrainingAnalyticsService } from "./training-analytics-service";

const healthResponse = t.Object({
  ok: t.Literal(true),
  data: t.Object({
    service: t.Literal("skill-matrix-server"),
    status: t.Literal("healthy"),
  }),
});

const readyResponse = t.Object({
  ok: t.Literal(true),
  data: t.Object({
    service: t.Literal("skill-matrix-server"),
    status: t.Literal("ready"),
    database: t.Literal("reachable"),
    migrations: t.Literal("current"),
  }),
});

const errorResponse = t.Object({
  ok: t.Literal(false),
  error: t.Object({
    code: t.String(),
    message: t.String(),
  }),
});

const sessionDataResponse = t.Object({
  factoryRead: t.Optional(t.Boolean()),
  accountId: t.String(),
  employeeId: t.String(),
  employeeNumber: t.String(),
  displayName: t.String(),
  departmentId: t.Optional(t.String()),
  role: t.Union([
    t.Literal("employee"),
    t.Literal("department_manager"),
    t.Literal("hr_admin"),
    t.Literal("executive_viewer"),
    t.Literal("system_admin"),
  ]),
  mustChangePassword: t.Boolean(),
});

const sessionEnvelopeResponse = t.Object({
  ok: t.Literal(true),
  data: sessionDataResponse,
});

const logoutEnvelopeResponse = t.Object({
  ok: t.Literal(true),
  data: t.Object({ loggedOut: t.Literal(true) }),
});

const resetPasswordEnvelopeResponse = t.Object({
  ok: t.Literal(true),
  data: t.Object({
    accountId: t.String(),
    mustChangePassword: t.Literal(true),
  }),
});

const employeeProfileEnvelopeResponse = t.Object({
  ok: t.Literal(true),
  data: t.Object({
    employeeId: t.String(),
    employeeNumber: t.String(),
    displayName: t.String(),
    departmentId: t.Optional(t.String()),
  }),
});

const accountSummaryResponse = t.Object({
  accountId: t.String(),
  employeeNumber: t.String(),
  displayName: t.String(),
  role: sessionDataResponse.properties.role,
  active: t.Boolean(),
  mustChangePassword: t.Boolean(),
});

const accountListEnvelopeResponse = t.Object({
  ok: t.Literal(true),
  data: t.Array(accountSummaryResponse),
});

const departmentResponse = t.Object({
  id: t.String(),
  code: t.String(),
  name: t.String(),
  active: t.Boolean(),
});

const positionResponse = t.Object({
  id: t.String(),
  code: t.String(),
  name: t.String(),
  departmentId: t.String(),
  departmentName: t.String(),
  active: t.Boolean(),
});

const employeeResponse = t.Object({
  photoUrl: t.Optional(t.String()),
  areaId: t.Optional(t.String()),
  areaName: t.Optional(t.String()),
  id: t.String(),
  employeeNumber: t.String(),
  displayName: t.String(),
  departmentId: t.Optional(t.String()),
  departmentName: t.Optional(t.String()),
  positionId: t.Optional(t.String()),
  positionName: t.Optional(t.String()),
  hireDate: t.Optional(t.String()),
  phone: t.Optional(t.String()),
  gender: t.Optional(t.String()),
  age: t.Optional(t.Number()),
  identityNumber: t.Optional(t.String()),
  tenureYears: t.Optional(t.Number()),
  education: t.Optional(t.String()),
  role: sessionDataResponse.properties.role,
  active: t.Boolean(),
});

const organizationErrorResponses = {
  400: errorResponse,
  401: errorResponse,
  403: errorResponse,
  404: errorResponse,
  409: errorResponse,
  422: errorResponse,
  500: errorResponse,
  503: errorResponse,
};

type AppDependencies = {
  appUrl?: string;
  authService?: AuthHttpService;
  organizationService?: OrganizationService;
  skillService?: SkillService;
  materialService?: MaterialService;
  trainingService?: TrainingService;
  assessmentService?: AssessmentService;
  trainingExamService?: TrainingExamService;
  notificationService?: NotificationService;
  reportService?: ReportService;
  trainingAnalyticsService?: TrainingAnalyticsService;
  auditService?: AuditService;
  readinessProbe?: ReadinessProbe;
  secureCookie?: boolean;
  mesSyncApiKey?: string;
  lihuaMesPhotoApiKey?: string;
};

const organizationActor = async (
  authService: AuthHttpService | undefined,
  request: Request,
): Promise<
  | { ok: true; actor: SessionView }
  | { ok: false; status: 401 | 403 | 503; code: string; message: string }
> => {
  if (!authService) {
    return { ok: false, status: 503, code: "AUTH_UNAVAILABLE", message: "登录服务暂不可用" };
  }
  const session = await authService.getSession(readSessionToken(request));
  if (!session.ok) {
    return {
      ok: false,
      status: session.error.status === 503 ? 503 : 401,
      code: session.error.code,
      message: session.error.message,
    };
  }
  if (session.data.mustChangePassword) {
    return {
      ok: false,
      status: 403,
      code: "PASSWORD_CHANGE_REQUIRED",
      message: "首次登录必须先修改密码",
    };
  }
  return { ok: true, actor: session.data };
};

const defaultReadinessProbe: ReadinessProbe = async () => ({
  ok: false,
  reason: "database-unavailable",
  message: "数据库就绪检查尚未配置",
});

const employeePhotoResponse = (photo: { bytes: Buffer; mime: string }) =>
  new Response(new Uint8Array(photo.bytes), {
    headers: {
      "content-type": photo.mime,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });

const mesKeyMatches = (request: Request, key: string) => {
  const token = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization")?.trim() ?? "")?.[1];
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return Boolean(token) && timingSafeEqual(digest(token ?? ""), digest(key));
};

const sessionCookieName = "skill_matrix_session";

const readSessionToken = (request: Request): string | undefined => {
  const cookie = request.headers.get("cookie");
  if (!cookie) return undefined;
  for (const part of cookie.split(";")) {
    const [name, ...valueParts] = part.trim().split("=");
    if (name === sessionCookieName) {
      return decodeURIComponent(valueParts.join("="));
    }
  }
  return undefined;
};

const createSessionCookie = (token: string, expiresAt: Date, secureCookie: boolean) =>
  `${sessionCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Expires=${expiresAt.toUTCString()}${secureCookie ? "; Secure" : ""}`;

const expiredSessionCookie = (secureCookie: boolean) =>
  `${sessionCookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookie ? "; Secure" : ""}`;

export const createApp = ({
  appUrl = "http://localhost:3101",
  authService,
  organizationService,
  skillService,
  materialService,
  trainingService,
  assessmentService,
  trainingExamService,
  notificationService,
  reportService,
  trainingAnalyticsService,
  auditService,
  readinessProbe = defaultReadinessProbe,
  secureCookie = false,
  mesSyncApiKey,
  lihuaMesPhotoApiKey,
}: AppDependencies = {}) =>
  new Elysia()
    .use(
      openapi({
        path: "/openapi",
        documentation: {
          info: {
            title: "技能矩阵系统 API",
            version: "0.1.0",
          },
        },
      }),
    )
    .use(
      cors({
        credentials: true,
        origin: appUrl,
      }),
    )
    .onError({ as: "global" }, ({ code, error, set }) => {
      if (code === "NOT_FOUND") {
        set.status = 404;
        return failure("NOT_FOUND", "接口不存在");
      }
      if (code === "VALIDATION") {
        set.status = 422;
        return failure("VALIDATION_ERROR", "请求参数无效");
      }

      console.error("unhandled API error", error);
      set.status = 500;
      return failure("INTERNAL_ERROR", "服务暂时不可用");
    })
    .post(
      "/api/auth/login",
      async ({ body, request, set }) => {
        if (!authService) {
          set.status = 503;
          return failure("AUTH_UNAVAILABLE", "登录服务暂不可用");
        }

        const reportedIp = request.headers.get("x-real-ip")?.trim();
        const ipAddress =
          reportedIp && reportedIp.length <= 45 && isIP(reportedIp) ? reportedIp : undefined;
        const userAgent = request.headers.get("user-agent") ?? undefined;
        const context = {
          ...(ipAddress ? { ipAddress } : {}),
          ...(userAgent ? { userAgent } : {}),
        };
        const result = await authService.login(body, context);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }

        set.headers["set-cookie"] = createSessionCookie(
          result.data.token,
          result.data.expiresAt,
          secureCookie,
        );
        return success(result.data.session);
      },
      {
        body: t.Object({
          employeeNumber: t.String({ minLength: 1, maxLength: 50 }),
          password: t.String({ minLength: 1, maxLength: 200 }),
        }),
        detail: {
          summary: "工号密码登录",
          tags: ["Auth"],
        },
        response: {
          200: sessionEnvelopeResponse,
          401: errorResponse,
          422: errorResponse,
          423: errorResponse,
          500: errorResponse,
          503: errorResponse,
        },
      },
    )
    .get(
      "/api/auth/session",
      async ({ request, set }) => {
        if (!authService) {
          set.status = 503;
          return failure("AUTH_UNAVAILABLE", "登录服务暂不可用");
        }
        const result = await authService.getSession(readSessionToken(request));
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        detail: {
          summary: "读取当前登录会话",
          tags: ["Auth"],
        },
        response: {
          200: sessionEnvelopeResponse,
          401: errorResponse,
          500: errorResponse,
          503: errorResponse,
        },
      },
    )
    .post(
      "/api/auth/change-password",
      async ({ body, request, set }) => {
        if (!authService) {
          set.status = 503;
          return failure("AUTH_UNAVAILABLE", "登录服务暂不可用");
        }
        const result = await authService.changePassword(readSessionToken(request), body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        set.headers["set-cookie"] = createSessionCookie(
          result.data.token,
          result.data.expiresAt,
          secureCookie,
        );
        return success(result.data.session);
      },
      {
        body: t.Object({
          currentPassword: t.String({ minLength: 1, maxLength: 200 }),
          newPassword: t.String({
            minLength: minimumPasswordLength,
            maxLength: maximumPasswordLength,
          }),
        }),
        detail: {
          summary: "修改首次或当前密码",
          tags: ["Auth"],
        },
        response: {
          200: sessionEnvelopeResponse,
          401: errorResponse,
          409: errorResponse,
          422: errorResponse,
          500: errorResponse,
          503: errorResponse,
        },
      },
    )
    .post(
      "/api/auth/logout",
      async ({ request, set }) => {
        if (!authService) {
          set.status = 503;
          return failure("AUTH_UNAVAILABLE", "登录服务暂不可用");
        }
        const result = await authService.logout(readSessionToken(request));
        set.headers["set-cookie"] = expiredSessionCookie(secureCookie);
        return success(result.data);
      },
      {
        detail: {
          summary: "退出当前会话",
          tags: ["Auth"],
        },
        response: {
          200: logoutEnvelopeResponse,
          500: errorResponse,
          503: errorResponse,
        },
      },
    )
    .get(
      "/api/employees/:employeeId/profile",
      async ({ params, request, set }) => {
        if (!authService) {
          set.status = 503;
          return failure("AUTH_UNAVAILABLE", "登录服务暂不可用");
        }
        const result = await authService.getEmployeeProfile(
          readSessionToken(request),
          params.employeeId,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ employeeId: t.String({ format: "uuid" }) }),
        detail: {
          summary: "按角色范围读取员工档案",
          tags: ["Employees"],
        },
        response: {
          200: employeeProfileEnvelopeResponse,
          401: errorResponse,
          403: errorResponse,
          500: errorResponse,
          503: errorResponse,
        },
      },
    )
    .get(
      "/api/admin/accounts",
      async ({ request, set }) => {
        if (!authService) {
          set.status = 503;
          return failure("AUTH_UNAVAILABLE", "登录服务暂不可用");
        }
        const result = await authService.listAccounts(readSessionToken(request));
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        detail: {
          summary: "系统管理员读取账号列表",
          tags: ["Auth"],
        },
        response: {
          200: accountListEnvelopeResponse,
          401: errorResponse,
          403: errorResponse,
          500: errorResponse,
          503: errorResponse,
        },
      },
    )
    .post(
      "/api/admin/accounts/:accountId/reset-password",
      async ({ body, params, request, set }) => {
        if (!authService) {
          set.status = 503;
          return failure("AUTH_UNAVAILABLE", "登录服务暂不可用");
        }
        const result = await authService.resetPassword(
          readSessionToken(request),
          params.accountId,
          body.temporaryPassword,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          temporaryPassword: t.String({
            minLength: minimumPasswordLength,
            maxLength: maximumPasswordLength,
          }),
        }),
        params: t.Object({
          accountId: t.String({ format: "uuid" }),
        }),
        detail: {
          summary: "系统管理员重置账号密码",
          tags: ["Auth"],
        },
        response: {
          200: resetPasswordEnvelopeResponse,
          401: errorResponse,
          403: errorResponse,
          409: errorResponse,
          422: errorResponse,
          500: errorResponse,
          503: errorResponse,
        },
      },
    )
    .get(
      "/api/organization/areas",
      async ({ query, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.listAreas(
          authenticated.actor,
          query.includeInactive === "true",
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        query: t.Object({ includeInactive: t.Optional(t.String()) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/organization/areas",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.createArea(authenticated.actor, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          name: t.String({ minLength: 1, maxLength: 100 }),
          departmentId: t.String({ format: "uuid" }),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .patch(
      "/api/organization/areas/:id",
      async ({ params, body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.updateArea(authenticated.actor, params.id, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({ name: t.String({ minLength: 1, maxLength: 100 }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/organization/areas/:id/deactivate",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.deactivateArea(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .patch(
      "/api/organization/employees/:id/area",
      async ({ params, body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.setEmployeeArea(
          authenticated.actor,
          params.id,
          body,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({ areaId: t.Union([t.String({ format: "uuid" }), t.Null()]) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/organization/departments",
      async ({ query, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.listDepartments(
          authenticated.actor,
          query.includeInactive === "true",
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        query: t.Object({ includeInactive: t.Optional(t.String()) }),
        response: {
          200: t.Object({ ok: t.Literal(true), data: t.Array(departmentResponse) }),
          ...organizationErrorResponses,
        },
      },
    )
    .post(
      "/api/organization/departments",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.createDepartment(authenticated.actor, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          code: t.String({ minLength: 1, maxLength: 30 }),
          name: t.String({ minLength: 1, maxLength: 100 }),
        }),
        response: {
          200: t.Object({ ok: t.Literal(true), data: departmentResponse }),
          ...organizationErrorResponses,
        },
      },
    )
    .patch(
      "/api/organization/departments/:id",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.updateDepartment(
          authenticated.actor,
          params.id,
          body,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({
          name: t.String({ minLength: 1, maxLength: 100 }),
          code: t.Optional(t.String({ minLength: 1, maxLength: 30 })),
        }),
        response: {
          200: t.Object({ ok: t.Literal(true), data: departmentResponse }),
          ...organizationErrorResponses,
        },
      },
    )
    .post(
      "/api/organization/departments/:id/deactivate",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.deactivateDepartment(
          authenticated.actor,
          params.id,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/organization/positions",
      async ({ query, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.listPositions(
          authenticated.actor,
          query.includeInactive === "true",
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        query: t.Object({ includeInactive: t.Optional(t.String()) }),
        response: {
          200: t.Object({ ok: t.Literal(true), data: t.Array(positionResponse) }),
          ...organizationErrorResponses,
        },
      },
    )
    .post(
      "/api/organization/positions",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.createPosition(authenticated.actor, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          code: t.String({ minLength: 1, maxLength: 30 }),
          name: t.String({ minLength: 1, maxLength: 100 }),
          departmentId: t.String({ format: "uuid" }),
        }),
        response: {
          200: t.Object({ ok: t.Literal(true), data: positionResponse }),
          ...organizationErrorResponses,
        },
      },
    )
    .patch(
      "/api/organization/positions/:id",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.updatePosition(
          authenticated.actor,
          params.id,
          body,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({
          name: t.String({ minLength: 1, maxLength: 100 }),
          code: t.Optional(t.String({ minLength: 1, maxLength: 30 })),
          departmentId: t.String({ format: "uuid" }),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/organization/positions/:id/deactivate",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.deactivatePosition(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/organization/employees/:id/photo",
      async ({ params, request, set }) => {
        const auth = await organizationActor(authService, request);
        set.headers["cache-control"] = "private, no-store";
        set.headers["x-content-type-options"] = "nosniff";
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.getEmployeePhoto(auth.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return employeePhotoResponse(result.data);
      },
      { params: t.Object({ id: t.String({ format: "uuid" }) }) },
    )
    .put(
      "/api/organization/employees/:id/photo",
      async ({ params, request, set, body }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.putEmployeePhoto(auth.actor, params.id, body.file);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({ file: t.File() }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .delete(
      "/api/organization/employees/:id/photo",
      async ({ params, request, set }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.removeEmployeePhoto(auth.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/organization/employees",
      async ({ query, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.listEmployees(authenticated.actor, {
          ...(query.active === "true"
            ? { active: true }
            : query.active === "false"
              ? { active: false }
              : {}),
          ...(query.query ? { query: query.query } : {}),
        });
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        query: t.Object({
          active: t.Optional(t.String()),
          query: t.Optional(t.String({ maxLength: 100 })),
        }),
        response: {
          200: t.Object({ ok: t.Literal(true), data: t.Array(employeeResponse) }),
          ...organizationErrorResponses,
        },
      },
    )
    .get(
      "/api/organization/employees/:id/assignments",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.listAssignments(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/organization/employees",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.createEmployee(authenticated.actor, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          areaId: t.Optional(t.String({ format: "uuid" })),
          role: t.Optional(t.Union([t.Literal("employee"), t.Literal("department_manager")])),
          employeeNumber: t.String({ minLength: 1, maxLength: 50 }),
          displayName: t.String({ minLength: 1, maxLength: 100 }),
          departmentCode: t.String({ minLength: 1, maxLength: 30 }),
          positionCode: t.String({ minLength: 1, maxLength: 30 }),
          hireDate: t.Optional(t.String()),
          phone: t.Optional(t.String({ maxLength: 30 })),
          gender: t.Optional(t.String({ maxLength: 10 })),
          age: t.Optional(t.Integer({ minimum: 0, maximum: 150 })),
          identityNumber: t.Optional(t.String({ maxLength: 30 })),
          tenureYears: t.Optional(t.Number({ minimum: 0, maximum: 100 })),
          education: t.Optional(t.String({ maxLength: 100 })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .patch(
      "/api/organization/employees/:id",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.updateEmployee(
          authenticated.actor,
          params.id,
          body,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({
          displayName: t.String({ minLength: 1, maxLength: 100 }),
          hireDate: t.Optional(t.String()),
          phone: t.Optional(t.String({ maxLength: 30 })),
          gender: t.Optional(t.String({ maxLength: 10 })),
          age: t.Optional(t.Integer({ minimum: 0, maximum: 150 })),
          identityNumber: t.Optional(t.String({ maxLength: 30 })),
          tenureYears: t.Optional(t.Number({ minimum: 0, maximum: 100 })),
          education: t.Optional(t.String({ maxLength: 100 })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/organization/employees/:id/assignment",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.changeAssignment(
          authenticated.actor,
          params.id,
          body,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({
          departmentId: t.String({ format: "uuid" }),
          positionId: t.String({ format: "uuid" }),
          reason: t.String({ minLength: 1, maxLength: 300 }),
          effectiveAt: t.Optional(t.String()),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/organization/employees/:id/deactivate",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.deactivateEmployee(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/organization/employees/import/dry-run",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        let rows;
        try {
          rows = await parseEmployeeWorkbook(await body.file.arrayBuffer());
        } catch (error) {
          set.status = 400;
          return failure("INVALID_WORKBOOK", `Excel 文件无法读取：${String(error)}`);
        }
        const result = await organizationService.dryRunImport(authenticated.actor, rows);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({ file: t.File({ maxSize: "10m" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/organization/employees/import/:previewId/confirm",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.confirmImport(
          authenticated.actor,
          params.previewId,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ previewId: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/organization/employees/export.xlsx",
      async ({ query, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!organizationService) {
          set.status = 503;
          return failure("ORGANIZATION_UNAVAILABLE", "组织服务暂不可用");
        }
        const result = await organizationService.exportEmployees(authenticated.actor, {
          ...(query.active === "true"
            ? { active: true }
            : query.active === "false"
              ? { active: false }
              : {}),
          ...(query.query ? { query: query.query } : {}),
        });
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        const workbook = await createEmployeeExport(result.data);
        return new Response(workbook, {
          headers: {
            "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "content-disposition": "attachment; filename=employees.xlsx",
          },
        });
      },
      {
        query: t.Object({
          active: t.Optional(t.String()),
          query: t.Optional(t.String({ maxLength: 100 })),
        }),
      },
    )
    .get(
      "/api/skills",
      async ({ query, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!skillService) {
          set.status = 503;
          return failure("SKILL_SERVICE_UNAVAILABLE", "技能服务暂不可用");
        }
        const result = await skillService.listSkills(authenticated.actor, {
          includeInactive: query.includeInactive === "true",
          ...(query.departmentId ? { departmentId: query.departmentId } : {}),
          ...(query.positionId ? { positionId: query.positionId } : {}),
          ...(query.query ? { query: query.query } : {}),
        });
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        query: t.Object({
          includeInactive: t.Optional(t.String()),
          departmentId: t.Optional(t.String({ format: "uuid" })),
          positionId: t.Optional(t.String({ format: "uuid" })),
          query: t.Optional(t.String({ maxLength: 100 })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/skills",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!skillService) {
          set.status = 503;
          return failure("SKILL_SERVICE_UNAVAILABLE", "技能服务暂不可用");
        }
        const result = await skillService.createSkill(authenticated.actor, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          code: t.String({ maxLength: 30 }),
          name: t.String({ maxLength: 100 }),
          category: t.Union([t.Literal("general"), t.Literal("professional"), t.Literal("core")]),
          reassessmentRequired: t.Boolean(),
          validityMonths: t.Optional(t.Integer({ minimum: 1, maximum: 120 })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .patch(
      "/api/skills/:id",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!skillService) {
          set.status = 503;
          return failure("SKILL_SERVICE_UNAVAILABLE", "技能服务暂不可用");
        }
        const result = await skillService.updateSkill(authenticated.actor, params.id, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({
          code: t.Optional(t.String({ minLength: 1, maxLength: 30 })),
          name: t.String({ maxLength: 100 }),
          category: t.Union([t.Literal("general"), t.Literal("professional"), t.Literal("core")]),
          reassessmentRequired: t.Boolean(),
          validityMonths: t.Optional(t.Integer({ minimum: 1, maximum: 120 })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/skills/:id/deactivate",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!skillService) {
          set.status = 503;
          return failure("SKILL_SERVICE_UNAVAILABLE", "技能服务暂不可用");
        }
        const result = await skillService.deactivateSkill(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/skills/:id/archive",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!skillService) {
          set.status = 503;
          return failure("SKILL_SERVICE_UNAVAILABLE", "技能服务暂不可用");
        }
        const result = await skillService.archiveSkill(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/position-skill-requirements",
      async ({ query, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!skillService) {
          set.status = 503;
          return failure("SKILL_SERVICE_UNAVAILABLE", "技能服务暂不可用");
        }
        const result = await skillService.listRequirements(
          authenticated.actor,
          query.positionId,
          query.departmentId,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        query: t.Object({
          positionId: t.Optional(t.String({ format: "uuid" })),
          departmentId: t.Optional(t.String({ format: "uuid" })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .delete(
      "/api/position-skill-requirements/:id",
      async ({ params, request, set }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!skillService) {
          set.status = 503;
          return failure("UNAVAILABLE", "技能服务暂不可用");
        }
        const result = await skillService.deactivateRequirement(auth.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .put(
      "/api/position-skill-requirements",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!skillService) {
          set.status = 503;
          return failure("SKILL_SERVICE_UNAVAILABLE", "技能服务暂不可用");
        }
        const result = await skillService.saveRequirement(authenticated.actor, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          positionId: t.String({ format: "uuid" }),
          skillId: t.String({ format: "uuid" }),
          requiredLevel: t.Integer({ minimum: 0, maximum: 4 }),
          required: t.Boolean(),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/position-skill-requirements/copy",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!skillService) {
          set.status = 503;
          return failure("SKILL_SERVICE_UNAVAILABLE", "技能服务暂不可用");
        }
        const result = await skillService.copyRequirements(authenticated.actor, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          sourcePositionId: t.String({ format: "uuid" }),
          targetPositionId: t.String({ format: "uuid" }),
          levelDelta: t.Integer({ minimum: -4, maximum: 4 }),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/skill-baselines/import/dry-run",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!skillService) {
          set.status = 503;
          return failure("SKILL_SERVICE_UNAVAILABLE", "技能服务暂不可用");
        }
        let rows;
        try {
          rows = await parseSkillBaselineWorkbook(await body.file.arrayBuffer());
        } catch (error) {
          set.status = 400;
          return failure("INVALID_WORKBOOK", `Excel 文件无法读取：${String(error)}`);
        }
        const result = await skillService.dryRunBaseline(authenticated.actor, rows);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({ file: t.File({ maxSize: "10m" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/skill-baselines/import/:previewId/confirm",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!skillService) {
          set.status = 503;
          return failure("SKILL_SERVICE_UNAVAILABLE", "技能服务暂不可用");
        }
        const result = await skillService.confirmBaseline(authenticated.actor, params.previewId);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ previewId: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/skill-matrix",
      async ({ query, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!skillService) {
          set.status = 503;
          return failure("SKILL_SERVICE_UNAVAILABLE", "技能服务暂不可用");
        }
        const result = await skillService.matrix(authenticated.actor, query);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        query: t.Object({
          areaId: t.Optional(t.String({ format: "uuid" })),
          departmentId: t.Optional(t.String({ format: "uuid" })),
          employeeId: t.Optional(t.String({ format: "uuid" })),
          positionId: t.Optional(t.String({ format: "uuid" })),
          skillId: t.Optional(t.String({ format: "uuid" })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/mes/v1/skill-matrix",
      async ({ request, set }) => {
        if (!mesSyncApiKey || mesSyncApiKey.length < 32 || !skillService) {
          set.status = 503;
          return failure("MES_SYNC_DISABLED", "MES 同步接口未启用");
        }
        if (!mesKeyMatches(request, mesSyncApiKey)) {
          set.status = 401;
          return failure("UNAUTHORIZED", "MES 同步凭据无效");
        }
        return success(await skillService.factoryMatrix());
      },
      {
        detail: {
          summary: "MES 只读拉取全厂技能矩阵（Bearer MES_SYNC_API_KEY）",
          tags: ["MES"],
        },
        response: { 200: t.Any(), 401: errorResponse, 503: errorResponse },
      },
    )
    .get(
      "/api/mes/v1/employees/:employeeNo/photo",
      async ({ params, request, set }) => {
        set.headers["cache-control"] = "private, no-store";
        if (
          !lihuaMesPhotoApiKey ||
          lihuaMesPhotoApiKey.length < 32 ||
          lihuaMesPhotoApiKey === mesSyncApiKey ||
          !organizationService
        ) {
          set.status = 503;
          return failure("MES_PHOTO_DISABLED", "MES 照片接口未启用");
        }
        if (!mesKeyMatches(request, lihuaMesPhotoApiKey)) {
          set.status = 401;
          return failure("UNAUTHORIZED", "MES 照片凭据无效");
        }
        const result = await organizationService.getMesEmployeePhoto(params.employeeNo);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return employeePhotoResponse(result.data);
      },
      {
        params: t.Object({ employeeNo: t.String({ minLength: 1, maxLength: 50 }) }),
        detail: { summary: "利华 MES 按工号只读获取在岗员工照片", tags: ["MES"] },
      },
    )
    .get(
      "/api/reports/training-analytics",
      async ({ request, set, query }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!trainingAnalyticsService) {
          set.status = 503;
          return failure("UNAVAILABLE", "培训统计服务暂不可用");
        }
        const result = await trainingAnalyticsService.dashboard(auth.actor, query);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        query: t.Object({
          year: t.Numeric({ minimum: 2000, maximum: 2100 }),
          departmentId: t.Optional(t.String({ format: "uuid" })),
          areaId: t.Optional(t.String({ format: "uuid" })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .put(
      "/api/training-plans/:id/hours",
      async ({ request, set, params, body }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!trainingAnalyticsService) {
          set.status = 503;
          return failure("UNAVAILABLE", "培训统计服务暂不可用");
        }
        const result = await trainingAnalyticsService.registerPlannedHours(
          auth.actor,
          params.id,
          body.plannedHours,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({ plannedHours: t.Number({ minimum: 0.01, maximum: 999999.99 }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .put(
      "/api/training-tasks/:id/hours",
      async ({ request, set, params, body }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!trainingAnalyticsService) {
          set.status = 503;
          return failure("UNAVAILABLE", "培训统计服务暂不可用");
        }
        const result = await trainingAnalyticsService.registerHours(
          auth.actor,
          params.id,
          body.actualHours,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({ actualHours: t.Number({ minimum: 0.01, maximum: 999999.99 }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/reports/dashboard",
      async ({ query, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!reportService) {
          set.status = 503;
          return failure("REPORT_SERVICE_UNAVAILABLE", "报表服务暂不可用");
        }
        const result = await reportService.dashboard(authenticated.actor, query);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        query: t.Object({
          departmentId: t.Optional(t.String({ format: "uuid" })),
          employeeId: t.Optional(t.String({ format: "uuid" })),
          positionId: t.Optional(t.String({ format: "uuid" })),
          skillId: t.Optional(t.String({ format: "uuid" })),
          status: t.Optional(
            t.Union([
              t.Literal("met"),
              t.Literal("gap"),
              t.Literal("unassessed"),
              t.Literal("expired"),
            ]),
          ),
          validity: t.Optional(
            t.Union([t.Literal("effective"), t.Literal("expiring_soon"), t.Literal("expired")]),
          ),
          dateFrom: t.Optional(t.String()),
          dateTo: t.Optional(t.String()),
          sortBy: t.Optional(
            t.Union([
              t.Literal("employeeNumber"),
              t.Literal("departmentName"),
              t.Literal("positionName"),
              t.Literal("skillCode"),
              t.Literal("status"),
            ]),
          ),
          sortOrder: t.Optional(t.Union([t.Literal("asc"), t.Literal("desc")])),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/reports/export.xlsx",
      async ({ query, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!reportService) {
          set.status = 503;
          return failure("REPORT_SERVICE_UNAVAILABLE", "报表服务暂不可用");
        }
        const result = await reportService.exportData(authenticated.actor, query);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return new Response(await createReportWorkbook(result.data), {
          headers: {
            "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "content-disposition": "attachment; filename=skill-matrix-report.xlsx",
          },
        });
      },
      {
        query: t.Object({
          departmentId: t.Optional(t.String({ format: "uuid" })),
          employeeId: t.Optional(t.String({ format: "uuid" })),
          positionId: t.Optional(t.String({ format: "uuid" })),
          skillId: t.Optional(t.String({ format: "uuid" })),
          status: t.Optional(
            t.Union([
              t.Literal("met"),
              t.Literal("gap"),
              t.Literal("unassessed"),
              t.Literal("expired"),
            ]),
          ),
          validity: t.Optional(
            t.Union([t.Literal("effective"), t.Literal("expiring_soon"), t.Literal("expired")]),
          ),
          dateFrom: t.Optional(t.String()),
          dateTo: t.Optional(t.String()),
          sortBy: t.Optional(
            t.Union([
              t.Literal("employeeNumber"),
              t.Literal("departmentName"),
              t.Literal("positionName"),
              t.Literal("skillCode"),
              t.Literal("status"),
            ]),
          ),
          sortOrder: t.Optional(t.Union([t.Literal("asc"), t.Literal("desc")])),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/notifications",
      async ({ request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!notificationService) {
          set.status = 503;
          return failure("NOTIFICATION_SERVICE_UNAVAILABLE", "通知服务暂不可用");
        }
        const result = await notificationService.list(authenticated.actor);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      { response: { 200: t.Any(), ...organizationErrorResponses } },
    )
    .patch(
      "/api/notifications/read-all",
      async ({ request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!notificationService) {
          set.status = 503;
          return failure("NOTIFICATION_SERVICE_UNAVAILABLE", "通知服务暂不可用");
        }
        const result = await notificationService.markRead(authenticated.actor);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      { response: { 200: t.Any(), ...organizationErrorResponses } },
    )
    .patch(
      "/api/notifications/:id/read",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!notificationService) {
          set.status = 503;
          return failure("NOTIFICATION_SERVICE_UNAVAILABLE", "通知服务暂不可用");
        }
        const result = await notificationService.markRead(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/admin/webhook-channels",
      async ({ request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!notificationService) {
          set.status = 503;
          return failure("NOTIFICATION_SERVICE_UNAVAILABLE", "通知服务暂不可用");
        }
        const result = await notificationService.listChannels(authenticated.actor);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      { response: { 200: t.Any(), ...organizationErrorResponses } },
    )
    .post(
      "/api/admin/webhook-channels",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!notificationService) {
          set.status = 503;
          return failure("NOTIFICATION_SERVICE_UNAVAILABLE", "通知服务暂不可用");
        }
        const result = await notificationService.createChannel(authenticated.actor, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          name: t.String({ maxLength: 100 }),
          webhookUrl: t.String({ maxLength: 2000 }),
          active: t.Boolean(),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .patch(
      "/api/admin/webhook-channels/:id",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!notificationService) {
          set.status = 503;
          return failure("NOTIFICATION_SERVICE_UNAVAILABLE", "通知服务暂不可用");
        }
        const result = await notificationService.updateChannel(
          authenticated.actor,
          params.id,
          body,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({
          name: t.Optional(t.String({ maxLength: 100 })),
          webhookUrl: t.Optional(t.String({ maxLength: 2000 })),
          active: t.Optional(t.Boolean()),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/admin/webhook-channels/:id/test",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!notificationService) {
          set.status = 503;
          return failure("NOTIFICATION_SERVICE_UNAVAILABLE", "通知服务暂不可用");
        }
        const result = await notificationService.testChannel(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/admin/notification-deliveries",
      async ({ request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!notificationService) {
          set.status = 503;
          return failure("NOTIFICATION_SERVICE_UNAVAILABLE", "通知服务暂不可用");
        }
        const result = await notificationService.listDeliveries(authenticated.actor);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      { response: { 200: t.Any(), ...organizationErrorResponses } },
    )
    .post(
      "/api/admin/notification-deliveries/:id/retry",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!notificationService) {
          set.status = 503;
          return failure("NOTIFICATION_SERVICE_UNAVAILABLE", "通知服务暂不可用");
        }
        const result = await notificationService.retry(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-plans/:id/submit",
      async ({ request, set, params }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("UNAVAILABLE", "服务暂不可用");
        }
        const result = await trainingService.submitPlan(auth.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-plans/:id/approve",
      async ({ request, set, params }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("UNAVAILABLE", "服务暂不可用");
        }
        const result = await trainingService.approvePlan(auth.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-plans/:id/reject",
      async ({ request, set, params, body }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("UNAVAILABLE", "服务暂不可用");
        }
        const result = await trainingService.rejectPlan(auth.actor, params.id, body.reason);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({ reason: t.String({ minLength: 1, maxLength: 500 }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .delete(
      "/api/training-plans/:id",
      async ({ request, set, params }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("UNAVAILABLE", "服务暂不可用");
        }
        const result = await trainingService.deletePlan(auth.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-tasks/:id/start",
      async ({ request, set, params }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("UNAVAILABLE", "服务暂不可用");
        }
        const result = await trainingService.startTask(auth.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-tasks/:id/complete",
      async ({ request, set, params }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("UNAVAILABLE", "服务暂不可用");
        }
        const result = await trainingService.completeTask(auth.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-materials/:id/archive",
      async ({ request, set, params }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!materialService) {
          set.status = 503;
          return failure("UNAVAILABLE", "服务暂不可用");
        }
        const result = await materialService.archive(auth.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/training-exams",
      async ({ request, set }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!trainingExamService) {
          set.status = 503;
          return failure("UNAVAILABLE", "服务暂不可用");
        }
        const result = await trainingExamService.list(auth.actor);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      { response: { 200: t.Any(), ...organizationErrorResponses } },
    )
    .post(
      "/api/training-exams",
      async ({ request, set, body }) => {
        const auth = await organizationActor(authService, request);
        if (!auth.ok) {
          set.status = auth.status;
          return failure(auth.code, auth.message);
        }
        if (!trainingExamService) {
          set.status = 503;
          return failure("UNAVAILABLE", "服务暂不可用");
        }
        const result = await trainingExamService.create(auth.actor, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          planId: t.String({ format: "uuid" }),
          employeeId: t.String({ format: "uuid" }),
          skillId: t.String({ format: "uuid" }),
          method: t.Union([
            t.Literal("written"),
            t.Literal("practical"),
            t.Literal("written_practical"),
          ]),
          score: t.Number({ minimum: 0, maximum: 100 }),
          passed: t.Boolean(),
          completedAt: t.String(),
          remarks: t.Optional(t.String({ maxLength: 500 })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/assessments",
      async ({ request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!assessmentService) {
          set.status = 503;
          return failure("ASSESSMENT_SERVICE_UNAVAILABLE", "技能评定服务暂不可用");
        }
        const result = await assessmentService.list(authenticated.actor);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      { response: { 200: t.Any(), ...organizationErrorResponses } },
    )
    .post(
      "/api/assessments",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!assessmentService) {
          set.status = 503;
          return failure("ASSESSMENT_SERVICE_UNAVAILABLE", "技能评定服务暂不可用");
        }
        const result = await assessmentService.create(authenticated.actor, {
          employeeId: body.employeeId,
          skillId: body.skillId,
          method: body.method,
          level: body.level,
          passed: body.passed === "true",
          assessedAt: body.assessedAt,
          ...(body.reason ? { reason: body.reason } : {}),
          ...(body.remediation ? { remediation: body.remediation } : {}),
          ...(body.replacesAssessmentId ? { replacesAssessmentId: body.replacesAssessmentId } : {}),
          ...(body.trainingExamId ? { trainingExamId: body.trainingExamId } : {}),
          ...(body.score !== undefined ? { score: body.score } : {}),
          ...(body.file
            ? {
                filename: body.file.name,
                mimeType: body.file.type,
                bytes: new Uint8Array(await body.file.arrayBuffer()),
              }
            : {}),
        });
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          employeeId: t.String({ format: "uuid" }),
          skillId: t.String({ format: "uuid" }),
          method: t.Union([
            t.Literal("written"),
            t.Literal("practical"),
            t.Literal("comprehensive"),
            t.Literal("written_practical"),
          ]),
          level: t.Numeric({ minimum: 0, maximum: 4 }),
          passed: t.Union([t.Literal("true"), t.Literal("false")]),
          reason: t.Optional(t.String({ maxLength: 500 })),
          remediation: t.Optional(t.String({ maxLength: 500 })),
          assessedAt: t.String(),
          trainingExamId: t.Optional(t.String({ format: "uuid" })),
          score: t.Optional(t.Numeric({ minimum: 0, maximum: 100 })),
          replacesAssessmentId: t.Optional(t.String({ format: "uuid" })),
          file: t.Optional(t.File({ maxSize: "25m" })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .put(
      "/api/assessments/:id",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!assessmentService) {
          set.status = 503;
          return failure("ASSESSMENT_SERVICE_UNAVAILABLE", "技能评定服务暂不可用");
        }
        const result = await assessmentService.update(authenticated.actor, params.id, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({
          employeeId: t.String({ format: "uuid" }),
          skillId: t.String({ format: "uuid" }),
          method: t.Union([
            t.Literal("written"),
            t.Literal("practical"),
            t.Literal("comprehensive"),
            t.Literal("written_practical"),
          ]),
          level: t.Integer({ minimum: 0, maximum: 4 }),
          passed: t.Boolean(),
          reason: t.Optional(t.String({ maxLength: 500 })),
          remediation: t.Optional(t.String({ maxLength: 500 })),
          assessedAt: t.String(),
          trainingExamId: t.Optional(t.String({ format: "uuid" })),
          score: t.Optional(t.Numeric({ minimum: 0, maximum: 100 })),
          replacesAssessmentId: t.Optional(t.String({ format: "uuid" })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/assessments/:id/submit",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!assessmentService) {
          set.status = 503;
          return failure("ASSESSMENT_SERVICE_UNAVAILABLE", "技能评定服务暂不可用");
        }
        const result = await assessmentService.submit(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/assessments/:id/manager-confirm",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!assessmentService) {
          set.status = 503;
          return failure("ASSESSMENT_SERVICE_UNAVAILABLE", "技能评定服务暂不可用");
        }
        const result = await assessmentService.managerConfirm(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/assessments/:id/return",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!assessmentService) {
          set.status = 503;
          return failure("ASSESSMENT_SERVICE_UNAVAILABLE", "技能评定服务暂不可用");
        }
        const result = await assessmentService.returnAssessment(
          authenticated.actor,
          params.id,
          body.reason,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({ reason: t.String({ maxLength: 500 }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/assessments/:id/archive",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!assessmentService) {
          set.status = 503;
          return failure("ASSESSMENT_SERVICE_UNAVAILABLE", "技能评定服务暂不可用");
        }
        const result = await assessmentService.archive(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/assessments/:id/void",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!assessmentService) {
          set.status = 503;
          return failure("ASSESSMENT_SERVICE_UNAVAILABLE", "技能评定服务暂不可用");
        }
        const result = await assessmentService.voidAssessment(
          authenticated.actor,
          params.id,
          body.reason,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({ reason: t.String({ maxLength: 500 }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/assessments/:id/evidence",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!assessmentService) {
          set.status = 503;
          return failure("ASSESSMENT_SERVICE_UNAVAILABLE", "技能评定服务暂不可用");
        }
        const result = await assessmentService.evidenceContent(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return authorizedPreviewResponse(request, result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/training-materials",
      async ({ query, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!materialService) {
          set.status = 503;
          return failure("MATERIAL_SERVICE_UNAVAILABLE", "培训资料服务暂不可用");
        }
        const result = await materialService.list(authenticated.actor, {
          includeInactive: query.includeInactive === "true",
          ...(query.query ? { query: query.query } : {}),
        });
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        query: t.Object({
          includeInactive: t.Optional(t.String()),
          query: t.Optional(t.String({ maxLength: 100 })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-materials/link",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!materialService) {
          set.status = 503;
          return failure("MATERIAL_SERVICE_UNAVAILABLE", "培训资料服务暂不可用");
        }
        const result = await materialService.createLink(authenticated.actor, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          title: t.String({ maxLength: 150 }),
          category: t.String({ maxLength: 80 }),
          trainingType: t.Optional(
            t.Union([
              t.Literal("professional"),
              t.Literal("general"),
              t.Literal("safety"),
              t.Literal("other"),
            ]),
          ),
          trainingName: t.Optional(t.String({ maxLength: 150 })),
          description: t.Optional(t.String({ maxLength: 500 })),
          externalUrl: t.String({ maxLength: 2000 }),
          skillIds: t.Array(t.String({ format: "uuid" })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-materials/upload",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!materialService) {
          set.status = 503;
          return failure("MATERIAL_SERVICE_UNAVAILABLE", "培训资料服务暂不可用");
        }
        let skillIds: string[];
        try {
          skillIds = Array.isArray(body.skillIds)
            ? body.skillIds
            : (JSON.parse(body.skillIds) as string[]);
        } catch {
          set.status = 400;
          return failure("INVALID_SKILLS", "关联技能格式无效");
        }
        if (
          !Array.isArray(skillIds) ||
          skillIds.some(
            (id) =>
              typeof id !== "string" ||
              !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
          )
        ) {
          set.status = 400;
          return failure("INVALID_SKILLS", "关联技能格式无效");
        }
        const result = await materialService.upload(authenticated.actor, {
          title: body.title,
          category: body.category,
          ...(body.trainingType ? { trainingType: body.trainingType } : {}),
          ...(body.trainingName ? { trainingName: body.trainingName } : {}),
          ...(body.description ? { description: body.description } : {}),
          skillIds,
          filename: body.file.name,
          mimeType: body.file.type,
          bytes: new Uint8Array(await body.file.arrayBuffer()),
        });
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          title: t.String({ maxLength: 150 }),
          category: t.String({ maxLength: 80 }),
          trainingType: t.Optional(
            t.Union([
              t.Literal("professional"),
              t.Literal("general"),
              t.Literal("safety"),
              t.Literal("other"),
            ]),
          ),
          trainingName: t.Optional(t.String({ maxLength: 150 })),
          description: t.Optional(t.String({ maxLength: 500 })),
          skillIds: t.Union([t.String(), t.Array(t.String({ format: "uuid" }))]),
          file: t.File({ maxSize: "25m" }),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .patch(
      "/api/training-materials/:id",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!materialService) {
          set.status = 503;
          return failure("MATERIAL_SERVICE_UNAVAILABLE", "培训资料服务暂不可用");
        }
        const result = await materialService.update(authenticated.actor, params.id, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({
          title: t.String({ maxLength: 150 }),
          category: t.String({ maxLength: 80 }),
          trainingType: t.Optional(
            t.Union([
              t.Literal("professional"),
              t.Literal("general"),
              t.Literal("safety"),
              t.Literal("other"),
            ]),
          ),
          trainingName: t.Optional(t.String({ maxLength: 150 })),
          description: t.Optional(t.String({ maxLength: 500 })),
          skillIds: t.Array(t.String({ format: "uuid" })),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-materials/:id/deactivate",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!materialService) {
          set.status = 503;
          return failure("MATERIAL_SERVICE_UNAVAILABLE", "培训资料服务暂不可用");
        }
        const result = await materialService.deactivate(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/training-materials/:id/content",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!materialService) {
          set.status = 503;
          return failure("MATERIAL_SERVICE_UNAVAILABLE", "培训资料服务暂不可用");
        }
        const result = await materialService.content(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        if (result.data.kind === "link") {
          if (new URL(request.url).searchParams.get("preview") === "true")
            return success({ kind: "link", url: result.data.url });
          return Response.redirect(result.data.url, 302);
        }
        return authorizedPreviewResponse(request, result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/training-plans/selection-options",
      async ({ request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        const result = await trainingService.listSelectionOptions(authenticated.actor);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      { response: { 200: t.Any(), ...organizationErrorResponses } },
    )
    .get(
      "/api/training-plans",
      async ({ request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        const result = await trainingService.listPlans(authenticated.actor);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      { response: { 200: t.Any(), ...organizationErrorResponses } },
    )
    .post(
      "/api/training-plans",
      async ({ body, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        const result = await trainingService.createPlan(authenticated.actor, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        body: t.Object({
          title: t.String({ maxLength: 150 }),
          trainingType: t.Optional(
            t.Union([
              t.Literal("professional"),
              t.Literal("general"),
              t.Literal("safety"),
              t.Literal("other"),
            ]),
          ),
          materialId: t.Optional(t.String({ format: "uuid" })),
          ownerEmployeeId: t.Optional(t.String({ format: "uuid" })),
          materialIds: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 100 })),
          ownerEmployeeIds: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 100 })),
          scopeDepartmentIds: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 100 })),
          scopePositionIds: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 1000 })),
          startAt: t.String(),
          dueAt: t.String(),
          historicalCompleted: t.Optional(t.Boolean()),
          plannedHours: t.Optional(
            t.Union([t.Number({ minimum: 0.01, maximum: 999999.99 }), t.Null()]),
          ),
          location: t.String({ maxLength: 150 }),
          scopeType: t.Union([
            t.Literal("department"),
            t.Literal("position"),
            t.Literal("employees"),
          ]),
          scopeDepartmentId: t.Optional(t.String({ format: "uuid" })),
          scopePositionId: t.Optional(t.String({ format: "uuid" })),
          scopeEmployeeIds: t.Optional(t.Array(t.String({ format: "uuid" }))),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .patch(
      "/api/training-plans/:id",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        const result = await trainingService.updatePlan(authenticated.actor, params.id, body);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({
          title: t.String({ maxLength: 150 }),
          trainingType: t.Optional(
            t.Union([
              t.Literal("professional"),
              t.Literal("general"),
              t.Literal("safety"),
              t.Literal("other"),
            ]),
          ),
          materialId: t.Optional(t.String({ format: "uuid" })),
          ownerEmployeeId: t.Optional(t.String({ format: "uuid" })),
          materialIds: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 100 })),
          ownerEmployeeIds: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 100 })),
          scopeDepartmentIds: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 100 })),
          scopePositionIds: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 1000 })),
          startAt: t.String(),
          dueAt: t.String(),
          historicalCompleted: t.Optional(t.Boolean()),
          plannedHours: t.Optional(
            t.Union([t.Number({ minimum: 0.01, maximum: 999999.99 }), t.Null()]),
          ),
          location: t.String({ maxLength: 150 }),
          scopeType: t.Union([
            t.Literal("department"),
            t.Literal("position"),
            t.Literal("employees"),
          ]),
          scopeDepartmentId: t.Optional(t.String({ format: "uuid" })),
          scopePositionId: t.Optional(t.String({ format: "uuid" })),
          scopeEmployeeIds: t.Optional(t.Array(t.String({ format: "uuid" }))),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-plans/:id/publish",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        const result = await trainingService.publishPlan(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-plans/:id/cancel",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        const result = await trainingService.cancelPlan(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-plans/:id/withdraw",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        const result = await trainingService.withdrawPlan(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/training-tasks",
      async ({ request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        const result = await trainingService.listTasks(authenticated.actor);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      { response: { 200: t.Any(), ...organizationErrorResponses } },
    )
    .post(
      "/api/training-tasks/:id/submit",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        const result = await trainingService.submitTask(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-tasks/:id/confirm",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        const result = await trainingService.confirmTask(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-tasks/:id/return",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        const result = await trainingService.returnTask(
          authenticated.actor,
          params.id,
          body.reason,
        );
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({ reason: t.String({ maxLength: 500 }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .post(
      "/api/training-plans/:id/batch-confirm",
      async ({ body, params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        let taskIds: string[];
        try {
          taskIds = Array.isArray(body.taskIds)
            ? body.taskIds
            : (JSON.parse(body.taskIds) as string[]);
        } catch {
          set.status = 400;
          return failure("INVALID_TASKS", "参训员工格式无效");
        }
        if (
          !Array.isArray(taskIds) ||
          taskIds.length === 0 ||
          taskIds.some(
            (id) =>
              typeof id !== "string" ||
              !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
                id,
              ),
          )
        ) {
          set.status = 400;
          return failure("INVALID_TASKS", "参训员工格式无效");
        }
        const result = await trainingService.batchConfirm(authenticated.actor, {
          planId: params.id,
          taskIds,
          filename: body.file.name,
          mimeType: body.file.type,
          bytes: new Uint8Array(await body.file.arrayBuffer()),
        });
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        body: t.Object({
          taskIds: t.Union([t.String(), t.Array(t.String({ format: "uuid" }), { minItems: 1 })]),
          file: t.File({ maxSize: "25m" }),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/training-evidence/:id/content",
      async ({ params, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!trainingService) {
          set.status = 503;
          return failure("TRAINING_SERVICE_UNAVAILABLE", "培训计划服务暂不可用");
        }
        const result = await trainingService.evidenceContent(authenticated.actor, params.id);
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return authorizedPreviewResponse(request, result.data);
      },
      {
        params: t.Object({ id: t.String({ format: "uuid" }) }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/admin/audit",
      async ({ query, request, set }) => {
        const authenticated = await organizationActor(authService, request);
        if (!authenticated.ok) {
          set.status = authenticated.status;
          return failure(authenticated.code, authenticated.message);
        }
        if (!auditService) {
          set.status = 503;
          return failure("AUDIT_SERVICE_UNAVAILABLE", "审计服务暂不可用");
        }
        const result = await auditService.list(authenticated.actor, {
          ...(query.source ? { source: query.source } : {}),
          ...(query.action ? { action: query.action } : {}),
          ...(query.limit ? { limit: Number(query.limit) } : {}),
        });
        if (!result.ok) {
          set.status = result.error.status;
          return failure(result.error.code, result.error.message);
        }
        return success(result.data);
      },
      {
        query: t.Object({
          source: t.Optional(t.Union([t.Literal("business"), t.Literal("security")])),
          action: t.Optional(t.String({ maxLength: 80 })),
          limit: t.Optional(t.String()),
        }),
        response: { 200: t.Any(), ...organizationErrorResponses },
      },
    )
    .get(
      "/api/health",
      () =>
        success({
          service: "skill-matrix-server" as const,
          status: "healthy" as const,
        }),
      {
        detail: {
          summary: "进程健康检查",
          tags: ["System"],
        },
        response: {
          200: healthResponse,
        },
      },
    )
    .get(
      "/api/ready",
      async ({ set }) => {
        const result = await readinessProbe();
        if (!result.ok) {
          set.status = 503;
          const code =
            result.reason === "database-unavailable"
              ? "DATABASE_UNAVAILABLE"
              : "MIGRATION_MISMATCH";
          return failure(code, result.message);
        }

        return success({
          service: "skill-matrix-server" as const,
          status: "ready" as const,
          database: "reachable" as const,
          migrations: "current" as const,
        });
      },
      {
        detail: {
          summary: "数据库及迁移就绪检查",
          tags: ["System"],
        },
        response: {
          200: readyResponse,
          503: errorResponse,
        },
      },
    );
