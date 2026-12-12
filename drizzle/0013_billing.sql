CREATE TABLE `pay_app_lines` (
	`id` int AUTO_INCREMENT NOT NULL,
	`payAppId` int NOT NULL,
	`sovLineId` int NOT NULL,
	`workThisPeriod` double NOT NULL DEFAULT 0,
	`storedMaterials` double NOT NULL DEFAULT 0,
	CONSTRAINT `pay_app_lines_id` PRIMARY KEY(`id`),
	CONSTRAINT `pay_app_lines_app_sov` UNIQUE(`payAppId`,`sovLineId`)
);
--> statement-breakpoint
CREATE TABLE `pay_apps` (
	`id` int AUTO_INCREMENT NOT NULL,
	`projectId` int NOT NULL,
	`number` int NOT NULL,
	`periodTo` date NOT NULL,
	`status` varchar(12) NOT NULL DEFAULT 'draft',
	`retainagePct` double NOT NULL DEFAULT 10,
	`submittedOn` date,
	`approvedOn` date,
	`paidAmount` double NOT NULL DEFAULT 0,
	`paidOn` date,
	`notes` text,
	`createdBy` int,
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `pay_apps_id` PRIMARY KEY(`id`),
	CONSTRAINT `pay_apps_project_number` UNIQUE(`projectId`,`number`)
);
--> statement-breakpoint
CREATE TABLE `sov_lines` (
	`id` int AUTO_INCREMENT NOT NULL,
	`projectId` int NOT NULL,
	`sortOrder` int NOT NULL DEFAULT 0,
	`itemNo` varchar(16) NOT NULL,
	`description` varchar(300) NOT NULL,
	`scheduledValue` double NOT NULL DEFAULT 0,
	`sequenceTaskId` int,
	`coItemId` int,
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `sov_lines_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `projects` ADD `estimatedManHours` double;--> statement-breakpoint
ALTER TABLE `projects` ADD `billingDay` int;--> statement-breakpoint
ALTER TABLE `projects` ADD `paymentTermsDays` int DEFAULT 30 NOT NULL;--> statement-breakpoint
CREATE INDEX `sov_project` ON `sov_lines` (`projectId`);