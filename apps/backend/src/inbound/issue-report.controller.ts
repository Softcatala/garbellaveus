import { Controller, Get, Post, Patch, Body, Param, Query, ParseIntPipe, BadRequestException, UseGuards } from '@nestjs/common';
import { ApiKeyGuard } from './api-key.guard';
import { IssueReportService } from '../service/issue-report.service';
import { IsString, IsNotEmpty, IsOptional, IsIn, MaxLength } from 'class-validator';
import { IssueReportStatus } from '../domain/issue-report.entity';

const STATUSES: IssueReportStatus[] = ['open', 'done'];

class CreateIssueReportDto {
  @IsString() @IsNotEmpty() @MaxLength(64) clipId: string;
  @IsString() @IsIn(['transcription', 'gender', 'dialect']) dimension: string;
  @IsOptional() @IsString() @MaxLength(2000) dimensionValue?: string;
  @IsString() @IsNotEmpty() @MaxLength(1000) message: string;
  @IsString() @IsNotEmpty() @MaxLength(64) username: string;
}

class UpdateIssueReportStatusDto {
  @IsString() @IsIn(STATUSES) status: IssueReportStatus;
}

@Controller('issue-reports')
export class IssueReportController {
  constructor(private readonly service: IssueReportService) {}

  @Post()
  async create(@Body() dto: CreateIssueReportDto) {
    return this.service.create(dto);
  }

  // Triage only (scripts): the frontend never reads reports, and they carry
  // the reporter's UUID, which is a player's only credential.
  @Get()
  @UseGuards(ApiKeyGuard)
  async list(@Query('status') status?: string) {
    if (status && !STATUSES.includes(status as IssueReportStatus)) {
      throw new BadRequestException(`status must be one of: ${STATUSES.join(', ')}`);
    }
    return this.service.findByStatus(status as IssueReportStatus | undefined);
  }

  @Patch(':id/status')
  @UseGuards(ApiKeyGuard)
  async updateStatus(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateIssueReportStatusDto) {
    return this.service.updateStatus(id, dto.status);
  }
}
