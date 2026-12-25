-- CreateEnum
CREATE TYPE "Role" AS ENUM ('SYSTEM_ADMIN', 'ORG_ADMIN', 'ELECTION_ADMIN', 'ROSTER_MANAGER', 'ELIGIBILITY_REVIEWER', 'TRUSTEE', 'OBSERVER', 'AUDITOR');

-- CreateEnum
CREATE TYPE "ResourceType" AS ENUM ('SYSTEM', 'ORGANIZATION', 'ELECTION_EVENT', 'ELECTION', 'GROUP');

-- CreateEnum
CREATE TYPE "MemberSource" AS ENUM ('UPLOAD', 'MANUAL', 'APPROVAL');

-- CreateEnum
CREATE TYPE "ElectionStatus" AS ENUM ('DRAFT', 'ROSTER_REVIEW', 'FROZEN', 'OPEN', 'CLOSED', 'EXTENSION_PENDING', 'EXTENDED', 'TALLY_READY', 'TALLY_HELD', 'TALLIED', 'PUBLISHED', 'CONFIRMED', 'CLOSED_UNOPENED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BallotType" AS ENUM ('SECRET', 'OPEN');

-- CreateEnum
CREATE TYPE "TurnoutVisibility" AS ENUM ('NONE', 'ELECTORATE', 'PUBLIC');

-- CreateEnum
CREATE TYPE "VoterListVisibility" AS ENUM ('ADMIN_ONLY', 'OBSERVERS', 'ELECTORATE');

-- CreateEnum
CREATE TYPE "ContestType" AS ENUM ('SINGLE', 'YES_NO', 'RANKED');

-- CreateEnum
CREATE TYPE "RequestKind" AS ENUM ('NOT_ON_ROSTER', 'WRONG_CATEGORY', 'REISSUE_TOKEN', 'OTHER');

-- CreateEnum
CREATE TYPE "RequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ActionKind" AS ENUM ('MANUAL_APPROVAL', 'ROSTER_CHANGE_AFTER_FREEZE', 'EXTEND', 'EARLY_CLOSE', 'CANCEL', 'CLOSE_UNOPENED', 'INVALIDATE', 'EXPORT_VOTER_LIST', 'FREEZE');

-- CreateEnum
CREATE TYPE "ActionStatus" AS ENUM ('PENDING', 'EXECUTED', 'REJECTED', 'EXPIRED');

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "sub" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "studentId" TEXT,
    "studentIdVerified" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastLoginAt" TIMESTAMP(3),

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Organization" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Organization_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Grant" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "Role",
    "permission" TEXT,
    "resourceType" "ResourceType" NOT NULL,
    "resourceId" TEXT,
    "note" TEXT,
    "expiresAt" TIMESTAMP(3),
    "grantedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "Grant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Group" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Group_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GroupVersion" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "source" "MemberSource" NOT NULL,
    "fileName" TEXT,
    "fileHash" TEXT,
    "memberCount" INTEGER NOT NULL,
    "contentHash" TEXT NOT NULL,
    "summary" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GroupVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GroupMember" (
    "id" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT,
    "category" TEXT,
    "source" "MemberSource" NOT NULL,

    CONSTRAINT "GroupMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ElectionEvent" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ElectionEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Election" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "eventId" TEXT,
    "title" TEXT NOT NULL,
    "status" "ElectionStatus" NOT NULL DEFAULT 'DRAFT',
    "opensAt" TIMESTAMP(3) NOT NULL,
    "closesAt" TIMESTAMP(3) NOT NULL,
    "ballotType" "BallotType" NOT NULL DEFAULT 'SECRET',
    "voterListVisibility" "VoterListVisibility" NOT NULL DEFAULT 'ADMIN_ONLY',
    "turnoutVisibility" "TurnoutVisibility" NOT NULL DEFAULT 'NONE',
    "turnoutRefreshMin" INTEGER NOT NULL DEFAULT 10,
    "rules" JSONB NOT NULL,
    "approvalRules" JSONB NOT NULL DEFAULT '{}',
    "groupVersionId" TEXT,
    "categoryFilter" TEXT,
    "frozenAt" TIMESTAMP(3),
    "rosterHash" TEXT,
    "issuerPublicKey" TEXT,
    "encryptionPublicKey" TEXT,
    "electionJson" JSONB,
    "createdById" TEXT,
    "parentElectionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Election_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Contest" (
    "id" TEXT NOT NULL,
    "electionId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "type" "ContestType" NOT NULL,
    "order" INTEGER NOT NULL DEFAULT 0,
    "winRule" JSONB,

    CONSTRAINT "Contest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Option" (
    "id" TEXT NOT NULL,
    "contestId" TEXT NOT NULL,
    "order" INTEGER NOT NULL DEFAULT 0,
    "number" INTEGER,
    "label" TEXT NOT NULL,
    "detail" JSONB,

    CONSTRAINT "Option_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Extension" (
    "id" TEXT NOT NULL,
    "electionId" TEXT NOT NULL,
    "round" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "actionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Extension_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ElectorateEntry" (
    "id" TEXT NOT NULL,
    "electionId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT,
    "category" TEXT,
    "source" "MemberSource" NOT NULL,
    "userId" TEXT,
    "tokenIssuedAt" TIMESTAMP(3),
    "reissueCount" INTEGER NOT NULL DEFAULT 0,
    "ineligibleAt" TIMESTAMP(3),
    "ineligibleReason" TEXT,

    CONSTRAINT "ElectorateEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Trustee" (
    "id" TEXT NOT NULL,
    "electionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "index" INTEGER NOT NULL,
    "publicKey" TEXT,
    "keyProof" JSONB,
    "keySubmittedAt" TIMESTAMP(3),
    "decryptedAt" TIMESTAMP(3),
    "keyDestroyedAt" TIMESTAMP(3),

    CONSTRAINT "Trustee_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IssuerKey" (
    "electionId" TEXT NOT NULL,
    "enc" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IssuerKey_pkey" PRIMARY KEY ("electionId")
);

-- CreateTable
CREATE TABLE "TurnoutSnapshot" (
    "electionId" TEXT NOT NULL,
    "electorate" INTEGER NOT NULL,
    "voted" INTEGER NOT NULL,
    "computedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TurnoutSnapshot_pkey" PRIMARY KEY ("electionId")
);

-- CreateTable
CREATE TABLE "EligibilityRequest" (
    "id" TEXT NOT NULL,
    "electionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "RequestKind" NOT NULL,
    "reason" TEXT,
    "attachmentKey" TEXT,
    "status" "RequestStatus" NOT NULL DEFAULT 'PENDING',
    "applyToGroup" BOOLEAN NOT NULL DEFAULT false,
    "actionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "EligibilityRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PendingAction" (
    "id" TEXT NOT NULL,
    "electionId" TEXT NOT NULL,
    "kind" "ActionKind" NOT NULL,
    "payload" JSONB NOT NULL,
    "proposerId" TEXT NOT NULL,
    "requiredApprovals" INTEGER NOT NULL,
    "status" "ActionStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "executedAt" TIMESTAMP(3),

    CONSTRAINT "PendingAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Approval" (
    "id" TEXT NOT NULL,
    "actionId" TEXT NOT NULL,
    "approverId" TEXT NOT NULL,
    "approve" BOOLEAN NOT NULL,
    "note" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Approval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Objection" (
    "id" TEXT NOT NULL,
    "electionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "resolution" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "Objection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OpenBallot" (
    "id" TEXT NOT NULL,
    "electionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "choices" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpenBallot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TallyResult" (
    "id" TEXT NOT NULL,
    "electionId" TEXT NOT NULL,
    "electorateCount" INTEGER NOT NULL,
    "issuedCount" INTEGER NOT NULL,
    "ballotCount" INTEGER NOT NULL,
    "ineligibleCount" INTEGER NOT NULL DEFAULT 0,
    "errorRatePct" DECIMAL(6,3) NOT NULL,
    "robustToError" BOOLEAN NOT NULL,
    "counts" JSONB NOT NULL,
    "outcome" JSONB NOT NULL,
    "boardHeadHash" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3),
    "confirmedAt" TIMESTAMP(3),

    CONSTRAINT "TallyResult_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "seq" BIGSERIAL NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actorId" TEXT,
    "action" TEXT NOT NULL,
    "resourceType" TEXT NOT NULL,
    "resourceId" TEXT,
    "detail" JSONB,
    "prevHash" TEXT NOT NULL,
    "hash" TEXT NOT NULL,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("seq")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_sub_key" ON "User"("sub");

-- CreateIndex
CREATE INDEX "User_studentId_idx" ON "User"("studentId");

-- CreateIndex
CREATE UNIQUE INDEX "Organization_slug_key" ON "Organization"("slug");

-- CreateIndex
CREATE INDEX "Grant_userId_idx" ON "Grant"("userId");

-- CreateIndex
CREATE INDEX "Grant_resourceType_resourceId_idx" ON "Grant"("resourceType", "resourceId");

-- CreateIndex
CREATE UNIQUE INDEX "Group_orgId_name_key" ON "Group"("orgId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "GroupVersion_groupId_version_key" ON "GroupVersion"("groupId", "version");

-- CreateIndex
CREATE INDEX "GroupMember_versionId_category_idx" ON "GroupMember"("versionId", "category");

-- CreateIndex
CREATE UNIQUE INDEX "GroupMember_versionId_studentId_key" ON "GroupMember"("versionId", "studentId");

-- CreateIndex
CREATE INDEX "Election_orgId_status_idx" ON "Election"("orgId", "status");

-- CreateIndex
CREATE INDEX "Election_eventId_idx" ON "Election"("eventId");

-- CreateIndex
CREATE UNIQUE INDEX "Option_contestId_number_key" ON "Option"("contestId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "Extension_electionId_round_key" ON "Extension"("electionId", "round");

-- CreateIndex
CREATE INDEX "ElectorateEntry_electionId_tokenIssuedAt_idx" ON "ElectorateEntry"("electionId", "tokenIssuedAt");

-- CreateIndex
CREATE INDEX "ElectorateEntry_userId_idx" ON "ElectorateEntry"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "ElectorateEntry_electionId_studentId_key" ON "ElectorateEntry"("electionId", "studentId");

-- CreateIndex
CREATE UNIQUE INDEX "Trustee_electionId_userId_key" ON "Trustee"("electionId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "Trustee_electionId_index_key" ON "Trustee"("electionId", "index");

-- CreateIndex
CREATE UNIQUE INDEX "EligibilityRequest_actionId_key" ON "EligibilityRequest"("actionId");

-- CreateIndex
CREATE INDEX "EligibilityRequest_electionId_status_idx" ON "EligibilityRequest"("electionId", "status");

-- CreateIndex
CREATE INDEX "PendingAction_electionId_status_idx" ON "PendingAction"("electionId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Approval_actionId_approverId_key" ON "Approval"("actionId", "approverId");

-- CreateIndex
CREATE UNIQUE INDEX "OpenBallot_electionId_userId_key" ON "OpenBallot"("electionId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "TallyResult_electionId_key" ON "TallyResult"("electionId");

-- CreateIndex
CREATE UNIQUE INDEX "AuditLog_hash_key" ON "AuditLog"("hash");

-- CreateIndex
CREATE INDEX "AuditLog_resourceType_resourceId_idx" ON "AuditLog"("resourceType", "resourceId");

-- CreateIndex
CREATE INDEX "AuditLog_actorId_idx" ON "AuditLog"("actorId");

-- AddForeignKey
ALTER TABLE "Grant" ADD CONSTRAINT "Grant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Grant" ADD CONSTRAINT "Grant_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Group" ADD CONSTRAINT "Group_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupVersion" ADD CONSTRAINT "GroupVersion_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "Group"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupMember" ADD CONSTRAINT "GroupMember_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "GroupVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ElectionEvent" ADD CONSTRAINT "ElectionEvent_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Election" ADD CONSTRAINT "Election_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Election" ADD CONSTRAINT "Election_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "ElectionEvent"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Election" ADD CONSTRAINT "Election_groupVersionId_fkey" FOREIGN KEY ("groupVersionId") REFERENCES "GroupVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Election" ADD CONSTRAINT "Election_parentElectionId_fkey" FOREIGN KEY ("parentElectionId") REFERENCES "Election"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Contest" ADD CONSTRAINT "Contest_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "Election"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Option" ADD CONSTRAINT "Option_contestId_fkey" FOREIGN KEY ("contestId") REFERENCES "Contest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Extension" ADD CONSTRAINT "Extension_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "Election"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ElectorateEntry" ADD CONSTRAINT "ElectorateEntry_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "Election"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ElectorateEntry" ADD CONSTRAINT "ElectorateEntry_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trustee" ADD CONSTRAINT "Trustee_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "Election"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trustee" ADD CONSTRAINT "Trustee_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IssuerKey" ADD CONSTRAINT "IssuerKey_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "Election"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TurnoutSnapshot" ADD CONSTRAINT "TurnoutSnapshot_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "Election"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EligibilityRequest" ADD CONSTRAINT "EligibilityRequest_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "Election"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EligibilityRequest" ADD CONSTRAINT "EligibilityRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EligibilityRequest" ADD CONSTRAINT "EligibilityRequest_actionId_fkey" FOREIGN KEY ("actionId") REFERENCES "PendingAction"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PendingAction" ADD CONSTRAINT "PendingAction_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "Election"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PendingAction" ADD CONSTRAINT "PendingAction_proposerId_fkey" FOREIGN KEY ("proposerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Approval" ADD CONSTRAINT "Approval_actionId_fkey" FOREIGN KEY ("actionId") REFERENCES "PendingAction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Approval" ADD CONSTRAINT "Approval_approverId_fkey" FOREIGN KEY ("approverId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Objection" ADD CONSTRAINT "Objection_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "Election"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Objection" ADD CONSTRAINT "Objection_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpenBallot" ADD CONSTRAINT "OpenBallot_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "Election"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpenBallot" ADD CONSTRAINT "OpenBallot_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TallyResult" ADD CONSTRAINT "TallyResult_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "Election"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 감사 로그는 덧붙이기만 한다: 수정·삭제를 DB에서 막는다.
CREATE FUNCTION "audit_log_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AuditLog_append_only"
  BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION "audit_log_append_only"();
