import { WorkflowEntrypoint } from 'cloudflare:workers';
import { MediaStore } from './media-store.js';
import { MetaClient } from './meta-client.js';
import { PostRepository, requireReceiptSchema } from './post-repository.js';
import { PostWorkflowRunner } from './post-workflow-core.js';
import { D1Repository } from './repository.js';
import { decryptToken } from './security.js';

export class PostWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    await requireReceiptSchema(this.env.OMELETTE_DB);
    const pageRepository = new D1Repository(this.env.OMELETTE_DB);
    const runner = new PostWorkflowRunner({
      repository: new PostRepository(this.env.OMELETTE_DB),
      mediaStore: new MediaStore(this.env.OMELETTE_MEDIA_BUCKET),
      decryptContent: (ciphertext, iv) => decryptToken(
        ciphertext,
        iv,
        this.env.OMELETTE_CONTENT_ENCRYPTION_KEY
      ),
      decryptPageToken: async (job) => {
        const record = await pageRepository.getPageToken(job.connection_id, job.page_id);
        if (!record?.token_ciphertext || !record?.token_iv) {
          const error = new Error('No hosted Page token is available.');
          error.statusCode = 401;
          throw error;
        }
        return decryptToken(
          record.token_ciphertext,
          record.token_iv,
          this.env.OMELETTE_TOKEN_ENCRYPTION_KEY
        );
      },
      metaClientFactory: (accessToken) => new MetaClient({ accessToken })
    });
    return runner.run(event.payload, step);
  }
}
