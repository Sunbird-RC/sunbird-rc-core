package e2e.registry;

import com.intuit.karate.Results;
import com.intuit.karate.Runner;
import static org.junit.jupiter.api.Assertions.*;
import org.junit.jupiter.api.Test;

class E2ETests {

    @Test
    void testParallel() {
        String mode = System.getenv().getOrDefault("MODE", "sync");
        System.setProperty("karate.env", mode);
        // The V2 stack (make test-v2) runs its own features; the V1 modes run the rest.
        Results results = Runner.path("v2".equals(mode) ? "classpath:e2e/v2" : "classpath:e2e/registry")
                .tags("~@ignore")
                //.outputCucumberJson(true)
                .parallel(5);
        assertEquals(0, results.getFailCount(), results.getErrorMessages());
    }

}
