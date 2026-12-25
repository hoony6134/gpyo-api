import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ActionsController } from "./actions/actions.controller.js";
import { ActionsService } from "./actions/actions.service.js";
import { AuditService } from "./audit/audit.service.js";
import { AccessGuard } from "./auth/access.guard.js";
import { AuthController } from "./auth/auth.controller.js";
import { AuthService } from "./auth/auth.service.js";
import { BoxClient, HttpBoxClient } from "./box/box-client.js";
import { Clock } from "./common/clock.js";
import { AppConfig, loadConfig } from "./common/config.js";
import { PrismaService } from "./common/prisma.service.js";
import { ElectionAdminController, VoterController } from "./elections/elections.controller.js";
import { ElectionsService } from "./elections/elections.service.js";
import { ElectorateService } from "./elections/electorate.service.js";
import { KeygenService } from "./elections/keygen.service.js";
import { LifecycleService } from "./elections/lifecycle.service.js";
import { ParticipantsController } from "./elections/participants.controller.js";
import { ParticipantsService } from "./elections/participants.service.js";
import { VisibilityService } from "./elections/visibility.js";
import { TallyService } from "./elections/tally.service.js";
import { VotingService } from "./elections/voting.service.js";
import { AdminController } from "./rbac/admin.controller.js";
import { OrgQuotaController } from "./rbac/quota.controller.js";
import { RbacService } from "./rbac/rbac.service.js";
import { RequestsController } from "./requests/requests.controller.js";
import { RequestsService } from "./requests/requests.service.js";
import { GroupAdminController } from "./rosters/group-admin.controller.js";
import { RostersController } from "./rosters/rosters.controller.js";
import { VaultController } from "./vault/vault.controller.js";
import { VaultService } from "./vault/vault.service.js";

@Module({
  controllers: [AuthController, AdminController, OrgQuotaController, RostersController, GroupAdminController, VoterController, ElectionAdminController, RequestsController, VaultController, ActionsController, ParticipantsController],
  providers: [
    { provide: AppConfig, useFactory: () => loadConfig() },
    { provide: BoxClient, useClass: HttpBoxClient },
    { provide: APP_GUARD, useClass: AccessGuard },
    Clock,
    PrismaService,
    AuditService,
    AuthService,
    RbacService,
    VisibilityService,
    KeygenService,
    ElectionsService,
    VotingService,
    TallyService,
    RequestsService,
    VaultService,
    ElectorateService,
    ParticipantsService,
    LifecycleService,
    ActionsService,
  ],
})
export class AppModule {}
