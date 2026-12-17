import { Controller, Post, Delete, Param, ParseIntPipe, Body, UseGuards, Headers } from '@nestjs/common';
import { TranscriptionService } from '../service/transcription.service';
import { ApiKeyGuard, requireApiKey } from './api-key.guard';
import { IsString, IsNotEmpty, IsOptional, MaxLength } from 'class-validator';

class CreateTranscriptionDto {
  @IsString() @IsNotEmpty() @MaxLength(64) clipId: string;
  @IsString() @IsNotEmpty() @MaxLength(64) origin: string;
  @IsString() @IsNotEmpty() @MaxLength(2000) text: string;
  @IsOptional() @IsString() @MaxLength(5000) metadata?: string;
}

@Controller('transcriptions')
export class TranscriptionController {
  constructor(private readonly service: TranscriptionService) {}

  @Post()
  async create(@Body() dto: CreateTranscriptionDto, @Headers('x-api-key') apiKey?: string) {
    // Browsers only ever post corrections as 'human'. Any other origin is a
    // pipeline (Whisper, Gemini, …) and can win the best-transcription choice,
    // so it needs the API key.
    if (dto.origin !== 'human') requireApiKey(apiKey);
    return this.service.create(dto);
  }

  @UseGuards(ApiKeyGuard)
  @Delete(':id')
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.service.remove(id);
    return { ok: true };
  }
}
