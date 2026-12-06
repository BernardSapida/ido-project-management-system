import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";

const client = new S3Client({
	credentials: {
		accessKeyId: process.env.APP_AWS_ACCESS_KEY_ID,
		secretAccessKey: process.env.APP_AWS_SECRET_ACCESS_KEY,
	},
	endpoint: process.env.APP_S3_ENDPOINT,
	forcePathStyle: true,
	region: process.env.APP_AWS_REGION,
	requestChecksumCalculation: "WHEN_REQUIRED",
});

// The storage container may still be starting, so retry for about a minute.
for (let attempt = 1; attempt <= 30; attempt++) {
	try {
		await client.send(new CreateBucketCommand({ Bucket: process.env.APP_AWS_S3_BUCKET }));
		console.log(`[setup] bucket "${process.env.APP_AWS_S3_BUCKET}" created`);
		process.exit(0);
	} catch (error) {
		if (error.name === "BucketAlreadyOwnedByYou" || error.name === "BucketAlreadyExists") {
			console.log(`[setup] bucket "${process.env.APP_AWS_S3_BUCKET}" already exists`);
			process.exit(0);
		}
		console.log(`[setup] storage not ready (${error.name}), retry ${attempt}/30`);
		await new Promise((resolve) => setTimeout(resolve, 2000));
	}
}

console.error("[setup] could not reach storage");
process.exit(1);
