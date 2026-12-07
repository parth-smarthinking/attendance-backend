import { Module } from '@nestjs/common';
import { GeofenceService } from './geofence.service';
import { SitesController } from './sites.controller';
import { SitesService } from './sites.service';

@Module({
  controllers: [SitesController],
  providers: [SitesService, GeofenceService],
  exports: [GeofenceService, SitesService],
})
export class SitesModule {}
