import { buildApp } from "./app.js";

const { app, config, jobService } = buildApp();

try {
  await app.listen({
    host: config.host,
    port: config.port
  });

  const resumedJobIds = await jobService.resumePendingJobs();
  if (resumedJobIds.length > 0) {
    app.log.info(
      {
        resumedJobIds
      },
      "Resumed pending transfer jobs after startup"
    );
  }
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
